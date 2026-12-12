import sharp from "sharp";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fetchAsset, publicUrl } from "./fetch.js";
import { selectEventImages } from "../image-selection.js";
import { IMAGE_SELECTION_CONFIG } from "../constants.js";
import logger from "../logger.js";

async function prepare(candidate, fetchImage) {
	const { buffer } = await fetchImage(candidate.url, true);
	const image = sharp(buffer, { limitInputPixels: 36_000_000 }).rotate();
	const { width, height, format } = await image.metadata();
	if (
		!["jpeg", "png", "webp", "avif", "heif", "gif"].includes(format) ||
		Math.max(width, height) < 480 ||
		Math.min(width, height) < 250 ||
		Math.max(width / height, height / width) > 3
	)
		return null;
	const preview = await image
		.clone()
		.resize(560, 560, { fit: "inside", withoutEnlargement: true })
		.webp({ quality: 75 })
		.toBuffer();
	const pixels = await sharp(preview)
		.resize(9, 8, { fit: "fill" })
		.removeAlpha()
		.greyscale()
		.raw()
		.toBuffer();
	const hash = [...pixels].flatMap((v, i) => (i % 9 ? [v > pixels[i - 1]] : []));
	return {
		...candidate,
		image,
		preview,
		hash,
		id: createHash("sha256").update(buffer).digest("hex").slice(0, 24),
	};
}

export async function buildGallery(
	event,
	candidates,
	dir,
	fetchImage = fetchAsset,
	select = selectEventImages,
) {
	const unique = [
		...new Map(candidates.filter((c) => publicUrl(c.url)).map((c) => [c.url, c])).values(),
	].slice(0, 12);
	const ready = [];
	const limit = IMAGE_SELECTION_CONFIG.MAX_IMAGE_CANDIDATES;
	for (let i = 0; i < unique.length && ready.length < limit; i += 3) {
		const batch = await Promise.allSettled(unique.slice(i, i + 3).map((c) => prepare(c, fetchImage)));
		for (const { value: pic } of batch) {
			if (
				!pic ||
				ready.length === limit ||
				ready.some(
					(other) => other.id === pic.id || other.hash.filter((bit, j) => bit !== pic.hash[j]).length < 5,
				)
			)
				continue;
			ready.push(pic);
		}
	}
	if (!ready.length) return [];
	const selection = await select({
		eventTitle: event.title,
		eventDescription: [event.description, event.datetime, event.locations?.[0]?.name]
			.filter(Boolean)
			.join(" • "),
		savedImages: ready,
	});
	// A provider outage can use the first viable candidate. An explicit rejection cannot.
	const chosen = selection ?? [{ id: 1, type: "photo", alt: ready[0].alt || "" }];
	const firstPhoto = chosen.findIndex((pick) => pick.type === "photo");
	if (firstPhoto > 0) chosen.unshift(...chosen.splice(firstPhoto, 1));
	await fs.mkdir(dir, { recursive: true });
	const result = [];
	for (const pick of chosen) {
		const pic = ready[pick.id - 1];
		if (
			(pick.type === "poster" && result.some((item) => item.type === "poster")) ||
			!pic ||
			result.some((item) => item.id === pic.id) ||
			result.length >= 5
		)
			continue;
		const large = pic.id + "-1600.webp";
		try {
			const info = await pic.image
				.clone()
				.resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
				.webp({ quality: 82 })
				.toFile(path.join(dir, large));
			const item = {
				id: pic.id,
				large,
				width: info.width,
				height: info.height,
				type: pick.type,
				alt: String(pick.alt || "").slice(0, 180),
				source: publicUrl(pic.source),
			};
			if (!result.length) {
				for (const width of [480, 960]) {
					const name = pic.id + "-" + width + ".webp";
					await pic.image
						.clone()
						.resize(width, Math.round((width * 9) / 16), { position: sharp.strategy.attention })
						.webp({ quality: 78 })
						.toFile(path.join(dir, name));
					item[width === 480 ? "small" : "cover"] = name;
				}
			}
			result.push(item);
		} catch (error) {
			logger.warn("Image processing failed", { errorMessage: error.message });
		}
	}
	return result;
}
