import path from "node:path";

export function files(images = []) {
	return images.flatMap((i) => [i.cover, i.small, i.large]).filter(Boolean);
}

export async function restoreImages(record, dir, download) {
	const { images = [], keys = {} } = record?.enrichment || {};
	const restored = new Set();
	const names = new Set([...files(images), record?.thumbnail]);
	for (const name of names) {
		const key = keys[name] || (name === record?.thumbnail && record?.thumbnailKey);
		if (!dir || !name || !key || path.basename(name) !== name) continue;
		try {
			if (await download(key, path.join(dir, name))) restored.add(name);
		} catch {
			/* A missing variant must not suppress the others. */
		}
	}
	return {
		thumbnail: restored.has(record?.thumbnail) ? record.thumbnail : null,
		images: images
			.filter((i) => restored.has(i.large))
			.map((i) => ({
				...i,
				cover: restored.has(i.cover) ? i.cover : undefined,
				small: restored.has(i.small) ? i.small : undefined,
			})),
		complete: Boolean(
			record?.thumbnail && restored.has(record.thumbnail) && files(images).every((f) => restored.has(f)),
		),
	};
}
