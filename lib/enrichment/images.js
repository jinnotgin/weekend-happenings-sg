import sharp from "sharp";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fetchAsset, publicUrl } from "./fetch.js";
import { selectEventImages } from "../image-selection.js";
import { IMAGE_SELECTION_CONFIG } from "../constants.js";
import logger from "../logger.js";

// Full-size pictures are preferred. Smaller ones (down to 320 by 180, common for social
// previews) are kept aside and used only when nothing full-size is left.
const FULL = { long: 480, short: 250 };
const SMALL = { long: 320, short: 180 };

async function prepare(candidate, fetchImage) {
	const { buffer } = await fetchImage(candidate.url, true);
	const image = sharp(buffer, { limitInputPixels: 36_000_000 }).rotate();
	const { width, height, format } = await image.metadata();
	if (
		!["jpeg", "png", "webp", "avif", "heif", "gif"].includes(format) ||
		Math.max(width, height) < SMALL.long ||
		Math.min(width, height) < SMALL.short ||
		Math.max(width / height, height / width) > 3
	)
		return null;
	const undersized = Math.max(width, height) < FULL.long || Math.min(width, height) < FULL.short;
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
		undersized,
		id: createHash("sha256").update(buffer).digest("hex").slice(0, 24),
	};
}

// Judges an image chosen under earlier, looser rules by the current ones.
// Returns true to keep it, false to drop it, null when no answer was available.
export async function reviewStoredImage(event, file, select = selectEventImages) {
	const buffer = await fs.readFile(file).catch(() => null);
	if (!buffer) return null;
	const picture = await prepare({ url: file }, async () => ({ buffer })).catch(() => null);
	if (!picture) return false; // unreadable, or below the smallest size accepted today
	const request = { eventTitle: event.title, eventDescription: describe(event), savedImages: [picture] };
	for (const relaxed of [false, true]) {
		const picks = await select({ ...request, relaxed });
		if (!Array.isArray(picks)) return null;
		if (picks.length) return true;
	}
	return false;
}

function describe(event) {
	return [event.description, event.datetime, event.locations?.[0]?.name].filter(Boolean).join(" • ");
}

export async function buildGallery(
	event,
	candidates,
	dir,
	fetchImage = fetchAsset,
	select = selectEventImages,
	{ relaxedPass = true } = {},
) {
	const unique = [
		...new Map(candidates.filter((c) => publicUrl(c.url)).map((c) => [c.url, c])).values(),
	].slice(0, 16);
	const ready = [];
	const spare = [];
	let unusable = 0;
	const limit = IMAGE_SELECTION_CONFIG.MAX_IMAGE_CANDIDATES;
	const same = (a, b) => a.id === b.id || a.hash.filter((bit, j) => bit !== b.hash[j]).length < 5;
	const duplicate = (pic) => [...ready, ...spare].some((other) => same(other, pic));
	for (let i = 0; i < unique.length && ready.length < limit; i += 3) {
		const batch = await Promise.allSettled(unique.slice(i, i + 3).map((c) => prepare(c, fetchImage)));
		for (const { value: pic } of batch) {
			if (!pic) {
				unusable += 1;
				continue;
			}
			if (ready.length === limit) continue;
			// A full-size copy of a picture already kept as a small preview replaces it.
			const smaller = pic.undersized ? -1 : spare.findIndex((other) => same(other, pic));
			if (smaller !== -1 && !ready.some((other) => same(other, pic))) {
				spare.splice(smaller, 1);
				ready.push(pic);
				continue;
			}
			if (duplicate(pic)) continue;
			(pic.undersized ? spare : ready).push(pic);
		}
	}
	// Small previews are a last resort: they are only reviewed when nothing full-size is left.
	if (!ready.length) ready.push(...spare.slice(0, limit));
	if (!ready.length) {
		logger.warn("Gallery: no candidate image could be downloaded at a usable size", {
			candidates: unique.length,
			unusable,
		});
		return [];
	}
	const eventDescription = describe(event);
	let selection = await select({ eventTitle: event.title, eventDescription, savedImages: ready });
	if (relaxedPass && Array.isArray(selection) && selection.length === 0) {
		// Nothing passed the strict review. A poster, flyer or a picture of the venue
		// still beats a blank listing, so ask once more with a looser brief for one image.
		logger.warn("Gallery: image review rejected every candidate; asking once with a looser brief", {
			candidates: ready.length,
		});
		selection = await select({ eventTitle: event.title, eventDescription, savedImages: ready, relaxed: true });
		if (Array.isArray(selection)) selection = selection.slice(0, 1);
	}
	// A provider outage should not replace an existing image with an unreviewed candidate.
	const chosen = selection ?? [];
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
