import fs from "node:fs/promises";
import { createEnricher } from "./index.js";
import logger from "../logger.js";

export function needsImageReview({ thumbnail, enrichment }) {
	return Boolean(thumbnail) && !enrichment?.images?.length && enrichment?.thumbnailReviewed !== thumbnail;
}

// Small rotating budget for dated events which no longer appear in article scrapes.
// The compiler has already downloaded the variants it could recover from R2.
export async function refreshCarried({
	events,
	registry,
	dir,
	limit = 8,
	enrich = createEnricher({
		dir,
		download: async (_key, file) =>
			fs.access(file).then(
				() => true,
				() => false,
			),
	}),
}) {
	const candidates = events
		.map((item) => ({ item, record: registry.events.get(item.id) }))
		.filter(({ record }) => record && /20\d\d/.test(record.datetime))
		.sort((a, b) =>
			// Images from before galleries existed go first: they have not met the current rules.
			Number(needsImageReview(b.record)) - Number(needsImageReview(a.record)) ||
			(a.record.enrichment?.maintenanceAt || "").localeCompare(b.record.enrichment?.maintenanceAt || ""),
		);
	for (const { item, record } of candidates.slice(0, limit)) {
		const copy = structuredClone(item);
		try {
			await enrich(copy, record, []);
			const { enrichment, ...output } = copy;
			if (!enrichment) continue;
			record.enrichment = { ...enrichment, maintenanceAt: new Date().toISOString() };
			record.link = output.link;
			if (output.thumbnail && record.thumbnail !== output.thumbnail) {
				record.thumbnail = output.thumbnail;
				record.thumbnailKey = null;
			} else if (!output.thumbnail && enrichment.rejectedThumbnail === record.thumbnail) {
				record.thumbnail = null;
				record.thumbnailKey = null;
			}
			Object.assign(item, output);
			registry.dirtyEvents.add(record.id);
		} catch (error) {
			logger.warn("Carried event refresh failed", { id: item.id, errorMessage: error.message });
		}
	}
}
