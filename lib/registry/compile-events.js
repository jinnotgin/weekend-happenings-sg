import { files, restoreImages } from "../enrichment/assets.js";
import fs from "node:fs/promises";
import path from "node:path";

import { isEventActiveForPublication, parseDisplayDate, toIsoDate } from "./store.js";

const CARRIED_THUMBNAIL_CONCURRENCY = 5;

async function defaultDownloadThumbnail(key, destinationPath) {
	const { downloadObject } = await import("#lib/upload-r2.js");
	return downloadObject(key, destinationPath);
}

async function mapWithConcurrency(items, limit, worker) {
	if (items.length === 0) return;
	let nextIndex = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (nextIndex < items.length) {
			const item = items[nextIndex++];
			await worker(item);
		}
	});
	await Promise.all(runners);
}

async function cleanupOrphanedThumbnails(compiledImageDir, droppedThumbnails, activeThumbnails) {
	if (!compiledImageDir || droppedThumbnails.size === 0) return;
	for (const filename of droppedThumbnails) {
		if (!filename || activeThumbnails.has(filename)) continue;
		const safeName = path.basename(filename);
		if (safeName !== filename) continue;
		await fs.rm(path.join(compiledImageDir, safeName), { force: true }).catch(() => {});
	}
}

function buildSourceIndex(sources) {
	const compiledSources = (Array.isArray(sources) ? sources : []).map((entry) => ({
		title: typeof entry?.title === "string" ? entry.title : null,
		url: typeof entry?.url === "string" ? entry.url : null,
	}));
	const sourceIndexByUrl = new Map();
	compiledSources.forEach((entry, index) => {
		const url = typeof entry.url === "string" ? entry.url.trim() : "";
		if (url && !sourceIndexByUrl.has(url)) {
			sourceIndexByUrl.set(url, index);
		}
	});
	return { compiledSources, sourceIndexByUrl };
}

function mapRecordSources(recordSources, compiledSources, sourceIndexByUrl) {
	if (!Array.isArray(recordSources)) return [];
	const indices = [];
	const seenIndices = new Set();
	for (const entry of recordSources) {
		const url = typeof entry?.url === "string" ? entry.url.trim() : "";
		if (!url) continue;
		let index = sourceIndexByUrl.get(url);
		if (index === undefined) {
			index = compiledSources.length;
			compiledSources.push({
				title: typeof entry?.title === "string" ? entry.title : null,
				url,
			});
			sourceIndexByUrl.set(url, index);
		}
		if (!seenIndices.has(index)) {
			seenIndices.add(index);
			indices.push(index);
		}
	}
	return indices;
}

function compileLegacyEvents(scrapedEvents, sources, today) {
	const compiledSources = (Array.isArray(sources) ? sources : []).map((entry) => ({
		title: typeof entry?.title === "string" ? entry.title : null,
		url: typeof entry?.url === "string" ? entry.url : null,
	}));
	const compiledEvents = [];
	const activeThumbnails = new Set();
	const droppedThumbnails = new Set();
	let droppedEnded = 0;

	for (const item of scrapedEvents) {
		delete item.enrichment;
		delete item.eligibility;
		const daterange = Array.isArray(item?.daterange) ? item.daterange : null;
		const dateStart = daterange ? parseDisplayDate(daterange[0]) : null;
		const dateEnd = daterange ? parseDisplayDate(daterange[1]) : null;
		if (isEventActiveForPublication({ dateStart, dateEnd }, today, { seenThisRun: true })) {
			compiledEvents.push(item);
			if (item?.thumbnail) activeThumbnails.add(item.thumbnail);
			for (const file of files(item.images)) activeThumbnails.add(file);
		} else {
			droppedEnded += 1;
			if (item?.thumbnail) droppedThumbnails.add(item.thumbnail);
			for (const file of files(item.images)) droppedThumbnails.add(file);
		}
	}

	return {
		compiledEvents,
		compiledSources,
		activeThumbnails,
		droppedThumbnails,
		stats: {
			scraped: scrapedEvents.length,
			published: compiledEvents.length,
			carriedForward: 0,
			droppedEnded,
			reusedCarriedThumbnails: 0,
		},
	};
}

/**
 * Compiles the public `events.json` and `sources.json` payloads by merging
 * active events from the current run with still-active carried-forward events
 * from the registry, while aligning every location with `venues.json`.
 */
export async function compilePublicEvents({
	scrapedEvents = [],
	eventMatches = new Map(),
	sources = [],
	registry = null,
	compiledImageDir = null,
	today = registry?.today ?? toIsoDate(),
	downloadThumbnail = defaultDownloadThumbnail,
	listedIds,
} = {}) {
	if (!registry) {
		const legacy = compileLegacyEvents(scrapedEvents, sources, today);
		await cleanupOrphanedThumbnails(
			compiledImageDir,
			legacy.droppedThumbnails,
			legacy.activeThumbnails
		);
		return {
			events: legacy.compiledEvents,
			sources: legacy.compiledSources,
			stats: legacy.stats,
		};
	}

	const { compiledSources, sourceIndexByUrl } = buildSourceIndex(sources);
	const seenEventIds = new Set();
	const freshActiveEvents = [];
	const activeThumbnails = new Set();
	const droppedThumbnails = new Set();
	let droppedEnded = 0;

	for (const item of scrapedEvents) {
		const resolvedSources = (Array.isArray(item?.source) ? item.source : [])
			.map((sourceIndex) => (Number.isInteger(sourceIndex) ? sources[sourceIndex] : null))
			.filter((entry) => typeof entry?.url === "string" && entry.url.trim().length > 0);

		const record = registry.upsertEvent(item, eventMatches.get(item)?.id ?? null, {
			sources: resolvedSources,
		});
		delete item.enrichment;
		delete item.eligibility;
		seenEventIds.add(record.id);

		item.id = record.id;
		item.title = record.title;
		item.first_seen = record.firstSeen;
		item.last_seen = record.lastSeen;
		if (!Array.isArray(item.daterange) && Array.isArray(record.daterange)) {
			item.daterange = record.daterange;
		}
		item.locations = registry.hydrateEventLocations(record);

		if (isEventActiveForPublication(record, today, { seenThisRun: true })) {
			freshActiveEvents.push(item);
			if (item.thumbnail) activeThumbnails.add(item.thumbnail);
			for (const file of files(item.images)) activeThumbnails.add(file);
		} else {
			droppedEnded += 1;
			if (item.thumbnail) droppedThumbnails.add(item.thumbnail);
			for (const file of files(item.images)) droppedThumbnails.add(file);
		}
	}

	const carriedRecords = registry.getCarriedForwardEvents(seenEventIds, listedIds);
	const carriedThumbnails = new Map();
	let reusedCarriedThumbnails = 0;

	await mapWithConcurrency(carriedRecords, CARRIED_THUMBNAIL_CONCURRENCY, async (record) => {
		const restored = await restoreImages(record, compiledImageDir, downloadThumbnail);
		carriedThumbnails.set(record.id, restored);
		if (restored.thumbnail) reusedCarriedThumbnails++;
	});

	const carriedEvents = carriedRecords.map((record) => {
		const {thumbnail,images} = carriedThumbnails.get(record.id);
		for (const file of files(images)) activeThumbnails.add(file);
		if (thumbnail) activeThumbnails.add(thumbnail);
		return {
			id: record.id,
			first_seen: record.firstSeen,
			last_seen: record.lastSeen,
			title: record.title,
			description: record.description ?? null,
			datetime: record.datetime ?? null,
			opening_hours: record.openingHours ?? null,
			daterange: record.daterange ?? null,
			category: Array.isArray(record.category) ? record.category : [],
			locations: registry.hydrateEventLocations(record),
			source: mapRecordSources(record.sources, compiledSources, sourceIndexByUrl),
			link: record.link ?? null,
			...(record.enrichment ? {links:record.enrichment.links, socials:record.enrichment.socials, images} : {}),
			thumbnail,
		};
	});

	await cleanupOrphanedThumbnails(compiledImageDir, droppedThumbnails, activeThumbnails);

	const compiledEvents = [...freshActiveEvents, ...carriedEvents];
	return {
		events: compiledEvents,
		sources: compiledSources,
		stats: {
			scraped: scrapedEvents.length,
			published: compiledEvents.length,
			carriedForward: carriedEvents.length,
			droppedEnded,
			reusedCarriedThumbnails,
		},
	};
}
