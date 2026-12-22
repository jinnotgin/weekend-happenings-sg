import { files } from "../enrichment/assets.js";
import { venueDomain } from "../enrichment/links.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isHiddenByCheck } from "../event-eligibility.js";
import { normalizeVenueName, normalizeEventTitle, slugify } from "./normalize.js";

// In-memory view of the registry for one run. Load everything once (a few hundred venues,
// recent events), mutate in memory, then write only what changed in a single commit().
// This keeps D1 to a handful of HTTP calls per run regardless of event count.

const SCHEMA_VERSION = "3";
const SCHEMA_PATH = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"db",
	"schema.sql"
);
const EVENT_MIGRATION_COLUMNS = [
	{ name: "enrichment_json", type: "TEXT" },
	{ name: "eligibility_json", type: "TEXT" },
	{ name: "opening_hours", type: "TEXT" },
	{ name: "locations_json", type: "TEXT" },
	{ name: "sources_json", type: "TEXT" },
	{ name: "merged_into", type: "TEXT" },
	{ name: "distinct_from_json", type: "TEXT" },
];
// Events not seen for this long are neither loaded nor matched against: their IDs age out
// (rows stay in the database). Shared with resolve-events.js.
export const EVENT_MATCH_WINDOW_DAYS = 60;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function toIsoDate(date = new Date()) {
	// Local calendar date (the workflow runs with TZ=Asia/Singapore).
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

export function addDays(isoDate, days) {
	const [year, month, day] = isoDate.split("-").map(Number);
	return toIsoDate(new Date(year, month - 1, day + days));
}

// "22 Feb 2026" -> "2026-02-22". The pipeline uses 01 Jan 1970 for "no start"; that maps to null.
export function parseDisplayDate(value) {
	if (typeof value !== "string") return null;
	const match = value.trim().match(/^(\d{1,2})\s+([A-Za-z]{3})[A-Za-z]*\s+(\d{4})$/);
	if (!match) return null;
	const monthIndex = MONTHS.indexOf(match[2].toLowerCase());
	if (monthIndex < 0) return null;
	const year = Number(match[3]);
	if (year <= 1970) return null;
	return `${year}-${String(monthIndex + 1).padStart(2, "0")}-${match[1].padStart(2, "0")}`;
}

// Determines whether an event belongs in events.json for `today` (YYYY-MM-DD).
// Dated events stay active through `dateEnd` (inclusive) or from `today <= dateStart`
// for open-ended upcoming events; undated/relative events only appear if seen this run.
export function isEventActiveForPublication(record, today, { seenThisRun = false } = {}) {
	if (!record) return false;
	if (record.dateEnd) return record.dateEnd >= today;
	if (record.dateStart && record.dateStart >= today) return true;
	return Boolean(seenThisRun);
}

function normalizeEventSources(sources) {
	if (!Array.isArray(sources)) return [];
	const seen = new Set();
	const normalized = [];
	for (const entry of sources) {
		const url = typeof entry?.url === "string" ? entry.url.trim() : "";
		if (!url || seen.has(url)) continue;
		seen.add(url);
		normalized.push({
			title: typeof entry?.title === "string" ? entry.title : null,
			url,
		});
	}
	return normalized;
}

async function ensureEventColumns(executor) {
	// Standalone PRAGMA table_info works on both node:sqlite and Cloudflare D1.
	const rows = await executor.all("PRAGMA table_info('events')");
	const existing = new Set(rows.map((row) => row.name));
	const missing = EVENT_MIGRATION_COLUMNS.filter((column) => !existing.has(column.name));
	if (missing.length > 0) {
		await executor.batch(
			missing.map((column) => ({
				sql: `ALTER TABLE events ADD COLUMN ${column.name} ${column.type}`,
			}))
		);
	}
}

function readSchemaStatements() {
	const sql = fs.readFileSync(SCHEMA_PATH, "utf-8");
	return sql
		.split("\n")
		.filter((line) => !line.trim().startsWith("--"))
		.join("\n")
		.split(";")
		.map((statement) => statement.trim())
		.filter(Boolean)
		.map((statement) => ({ sql: statement }));
}

function parseJson(value, fallback) {
	if (typeof value !== "string" || value.length === 0) return fallback;
	try {
		return JSON.parse(value);
	} catch {
		return fallback;
	}
}

function randomId(length = 10) {
	const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
	let id = "";
	for (let index = 0; index < length; index++) {
		id += alphabet[Math.floor(Math.random() * alphabet.length)];
	}
	return id;
}

export class Registry {
	constructor({ executor, durable, today }) {
		this.executor = executor;
		this.durable = durable;
		this.today = today;
		this.venues = new Map();
		this.aliases = new Map();
		this.events = new Map();
		this.dirtyVenues = new Set();
		this.newAliases = new Map();
		this.dirtyEvents = new Set();
		this.stats = { newVenues: 0, newAliases: 0, newEvents: 0, matchedEvents: 0 };
	}

	static async open({ executor, durable = false, today = toIsoDate() }) {
		const registry = new Registry({ executor, durable, today });
		await executor.batch(readSchemaStatements());
		await ensureEventColumns(executor);
		await registry.load();
		return registry;
	}

	async load() {
		const [venueRows, aliasRows, eventRows] = await Promise.all([
			this.executor.all("SELECT * FROM venues"),
			this.executor.all("SELECT alias, venue_id FROM venue_aliases"),
			this.executor.all(
				"SELECT * FROM events WHERE last_seen >= ? OR date_end >= ? OR (date_end IS NULL AND date_start >= ?)",
				[addDays(this.today, -EVENT_MATCH_WINDOW_DAYS), this.today, this.today]
			),
		]);
		for (const row of venueRows) {
			this.venues.set(row.id, {
				id: row.id,
				name: row.name,
				region: row.region ?? null,
				lat: row.lat ?? null,
				lng: row.lng ?? null,
				nearestMrt: row.nearest_mrt ?? null,
				mapsUrl: row.maps_url ?? null,
				locateAttempts: Number(row.locate_attempts ?? 0),
				firstSeen: row.first_seen,
				lastSeen: row.last_seen,
				mergedInto: row.merged_into ?? null,
			});
		}
		for (const row of aliasRows) {
			this.aliases.set(row.alias, row.venue_id);
		}
		for (const row of eventRows) {
			this.events.set(row.id, {
				id: row.id,
				title: row.title,
				titleKey: row.title_key,
				description: row.description ?? null,
				datetime: row.datetime ?? null,
				openingHours: row.opening_hours ?? null,
				dateStart: row.date_start ?? null,
				dateEnd: row.date_end ?? null,
				daterange: parseJson(row.daterange_json, null),
				category: parseJson(row.category_json, []),
				venueIds: parseJson(row.venue_ids_json, []),
				locations: row.locations_json != null ? parseJson(row.locations_json, null) : null,
				sources: row.sources_json != null ? parseJson(row.sources_json, null) : null,
				enrichment: parseJson(row.enrichment_json, null),
				eligibility: parseJson(row.eligibility_json, null),
				link: row.link ?? null,
				thumbnail: row.thumbnail ?? null,
				thumbnailKey: row.thumbnail_key ?? null,
				firstSeen: row.first_seen,
				lastSeen: row.last_seen,
				seenCount: Number(row.seen_count ?? 1),
				mergedInto: row.merged_into ?? null,
				// Events the duplicate check (or a person) decided are not this one.
				distinctFrom: parseJson(row.distinct_from_json, []),
			});
		}
	}

	// ---------- venues ----------

	// Follows merged_into chains to the surviving venue (cycle-safe).
	canonicalVenueId(id) {
		const seen = new Set();
		let current = id;
		while (current && !seen.has(current)) {
			seen.add(current);
			const venue = this.venues.get(current);
			if (!venue?.mergedInto) return venue ? current : null;
			current = venue.mergedInto;
		}
		return null;
	}

	getVenue(id) {
		const canonicalId = this.canonicalVenueId(id);
		return canonicalId ? this.venues.get(canonicalId) : null;
	}

	findVenueByName(rawName) {
		const alias = normalizeVenueName(rawName);
		if (!alias) return null;
		const venueId = this.aliases.get(alias);
		return venueId ? this.getVenue(venueId) : null;
	}

	activeVenues() {
		return [...this.venues.values()].filter((venue) => !venue.mergedInto);
	}

	addAlias(rawName, venueId) {
		const alias = normalizeVenueName(rawName);
		if (!alias || this.aliases.has(alias)) return;
		this.aliases.set(alias, venueId);
		this.newAliases.set(alias, { venueId, rawName });
		this.stats.newAliases += 1;
	}

	createVenue(name, rawNames = []) {
		const base = `v_${slugify(name)}`;
		let id = base;
		for (let suffix = 2; this.venues.has(id); suffix++) {
			id = `${base}-${suffix}`;
		}
		const venue = {
			id,
			name,
			region: null,
			lat: null,
			lng: null,
			nearestMrt: null,
			mapsUrl: null,
			locateAttempts: 0,
			firstSeen: this.today,
			lastSeen: this.today,
			mergedInto: null,
		};
		this.venues.set(id, venue);
		this.dirtyVenues.add(id);
		this.stats.newVenues += 1;
		for (const rawName of [name, ...rawNames]) {
			this.addAlias(rawName, id);
		}
		return venue;
	}

	touchVenue(id) {
		const venue = this.getVenue(id);
		if (!venue || venue.lastSeen === this.today) return;
		venue.lastSeen = this.today;
		this.dirtyVenues.add(venue.id);
	}

	needsLocation(id) {
		const venue = this.getVenue(id);
		return Boolean(venue) && (venue.lat === null || venue.lng === null) && venue.locateAttempts < 3;
	}

	setVenueLocation(id, location) {
		const venue = this.getVenue(id);
		if (!venue) return;
		venue.locateAttempts += 1;
		if (location) {
			venue.region = location.approximate_region ?? venue.region;
			venue.lat = location.approximate_gps?.lat ?? venue.lat;
			venue.lng = location.approximate_gps?.lng ?? venue.lng;
			venue.nearestMrt = location.approximate_nearest_mrt ?? venue.nearestMrt;
			venue.mapsUrl = location.google_maps_url ?? venue.mapsUrl;
		}
		this.dirtyVenues.add(venue.id);
	}

	mergeVenue(fromId, intoId) {
		const from = this.venues.get(fromId);
		const intoCanonical = this.canonicalVenueId(intoId);
		if (!from || !intoCanonical || this.canonicalVenueId(fromId) === intoCanonical) {
			throw new Error(`Cannot merge ${fromId} into ${intoId}`);
		}
		from.mergedInto = intoCanonical;
		this.dirtyVenues.add(fromId);
	}

	// Location fields in the shape events.json has always used.
	venueLocationFields(id) {
		const venue = this.getVenue(id);
		if (!venue) return null;
		return {
			venue_id: venue.id,
			venue_name: venue.name,
			approximate_region: venue.region,
			approximate_gps:
				venue.lat !== null || venue.lng !== null ? { lat: venue.lat, lng: venue.lng } : null,
			approximate_nearest_mrt: venue.nearestMrt,
			google_maps_url: venue.mapsUrl,
		};
	}

	// venues.json for the frontend: every live venue plus redirects for merged IDs.
	exportPublicVenues() {
		const venues = this.activeVenues()
			.map((venue) => ({
				id: venue.id,
				name: venue.name,
				approximate_region: venue.region,
				approximate_gps:
					venue.lat !== null || venue.lng !== null ? { lat: venue.lat, lng: venue.lng } : null,
				approximate_nearest_mrt: venue.nearestMrt,
				google_maps_url: venue.mapsUrl,
				official_domain: venueDomain(venue.name),
				last_seen: venue.lastSeen,
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
		const redirects = {};
		for (const venue of this.venues.values()) {
			if (!venue.mergedInto) continue;
			const target = this.canonicalVenueId(venue.id);
			if (target) redirects[venue.id] = target;
		}
		return { venues, redirects };
	}

	// ---------- events ----------

	createEventId() {
		let id;
		do {
			id = `e_${randomId()}`;
		} while (this.events.has(id));
		return id;
	}

	// Inserts or refreshes an event. `matchedId` keeps an existing identity.
	// Follows merged_into chains to the surviving event (cycle-safe).
	canonicalEventId(id) {
		const seen = new Set();
		let current = id;
		while (current && !seen.has(current)) {
			seen.add(current);
			const event = this.events.get(current);
			if (!event?.mergedInto) return event ? current : null;
			current = event.mergedInto;
		}
		return null;
	}

	// Retires a duplicate event. The survivor keeps its own title and dates, and takes the
	// duplicate's images when it has none, so a merge never leaves a blank listing.
	mergeEvent(fromId, intoId) {
		const into = this.events.get(this.canonicalEventId(intoId));
		const from = this.events.get(fromId);
		if (!from || !into || from.id === into.id || from.mergedInto) {
			throw new Error(`Cannot merge event ${fromId} into ${intoId}`);
		}
		from.mergedInto = into.id;
		if (!into.thumbnail && from.thumbnail) {
			into.thumbnail = from.thumbnail;
			into.thumbnailKey = from.thumbnailKey;
			if (from.enrichment?.images?.length) {
				into.enrichment = {
					...(into.enrichment || {}),
					images: from.enrichment.images,
					keys: from.enrichment.keys || {},
					imagesChecked: from.enrichment.imagesChecked ?? null,
				};
			}
		}
		const urls = new Set((into.sources || []).map((source) => source.url));
		into.sources = [...(into.sources || []), ...(from.sources || []).filter((source) => !urls.has(source.url))];
		if (from.firstSeen < into.firstSeen) into.firstSeen = from.firstSeen;
		this.dirtyEvents.add(from.id);
		this.dirtyEvents.add(into.id);
		this.stats.mergedEvents = (this.stats.mergedEvents ?? 0) + 1;
		return into;
	}

	// Restores a merged event as its own listing and records that the pair are different,
	// so the duplicate sweep never merges them again.
	unmergeEvent(id) {
		const event = this.events.get(id);
		if (!event?.mergedInto) throw new Error(`Event ${id} is not merged`);
		const survivor = this.canonicalEventId(event.mergedInto);
		event.mergedInto = null;
		this.dirtyEvents.add(event.id);
		if (survivor) this.markEventsDistinct(event.id, survivor);
		return survivor ? this.events.get(survivor) : null;
	}

	markEventsDistinct(aId, bId) {
		const a = this.events.get(aId);
		const b = this.events.get(bId);
		if (!a || !b || a.id === b.id) return;
		for (const [record, other] of [[a, b], [b, a]]) {
			record.distinctFrom ??= [];
			if (record.distinctFrom.includes(other.id)) continue;
			record.distinctFrom.push(other.id);
			this.dirtyEvents.add(record.id);
		}
	}

	areEventsDistinct(aId, bId) {
		return Boolean(
			this.events.get(aId)?.distinctFrom?.includes(bId) || this.events.get(bId)?.distinctFrom?.includes(aId)
		);
	}

	// Merged event IDs and where they now live, for anything that saved an old ID.
	exportEventRedirects() {
		const redirects = {};
		for (const event of this.events.values()) {
			if (!event.mergedInto) continue;
			const target = this.canonicalEventId(event.id);
			if (target) redirects[event.id] = target;
		}
		return redirects;
	}

	upsertEvent(event, matchedId = null, { sources = null } = {}) {
		const canonicalId = matchedId ? this.canonicalEventId(matchedId) : null;
		const existing = canonicalId ? this.events.get(canonicalId) : null;
		const id = existing?.id ?? this.createEventId();
		// Cached dates belong to the datetime text they were derived from. Retaining
		// them after a failed reschedule enrichment would cache the old dates under
		// the new text, causing later runs to skip enrichment indefinitely.
		const sameDatetime = typeof event.datetime === "string" && event.datetime.trim().length > 0 &&
			event.datetime.trim() === existing?.datetime?.trim();
		const daterange = Array.isArray(event.daterange)
			? event.daterange
			: sameDatetime ? existing?.daterange ?? null : null;
		const locations = Array.isArray(event.locations)
			? event.locations.filter(Boolean).map((location) => {
				const rawVenueId =
					typeof location?.venue_id === "string" && location.venue_id.trim().length > 0
						? location.venue_id.trim()
						: null;
				const venueId = rawVenueId ? (this.canonicalVenueId(rawVenueId) ?? rawVenueId) : null;
				const rawName =
					typeof location?.name === "string" && location.name.trim().length > 0
						? location.name.trim()
						: null;
				const name = rawName ?? (venueId ? this.getVenue(venueId)?.name ?? null : null);
				return { name, venue_id: venueId };
			})
			: [];
		const venueIds = locations.map((location) => location.venue_id).filter(Boolean);
		// An image the current rules turned down must not come back through the fallback below.
		const rejectedImage = existing?.thumbnail && event.enrichment?.rejectedThumbnail === existing.thumbnail;
		const dropImage = rejectedImage || (event.enrichment && event.datetime !== existing?.datetime);
		const record = {
			id,
			// A matched event keeps its saved title: the model words titles differently on
			// every run, and a changing title is what lets duplicates slip past matching.
			title: existing?.title ?? event.title,
			titleKey: existing?.titleKey || normalizeEventTitle(existing?.title ?? event.title),
			description: event.description ?? null,
			datetime: event.datetime ?? null,
			openingHours: event.opening_hours ?? null,
			dateStart: daterange ? parseDisplayDate(daterange[0]) : null,
			dateEnd: daterange ? parseDisplayDate(daterange[1]) : null,
			daterange,
			category: Array.isArray(event.category) ? event.category : [],
			venueIds,
			locations,
			sources: Array.isArray(sources) ? normalizeEventSources(sources) : [],
			enrichment: event.enrichment ?? existing?.enrichment ?? null,
			eligibility: event.eligibility ?? null,
			link: event.enrichment ? event.link : event.link ?? existing?.link ?? null,
			thumbnail: event.thumbnail ?? (dropImage ? null : existing?.thumbnail ?? null),
			thumbnailKey: event.thumbnail
				? event.thumbnail === existing?.thumbnail
					? existing?.thumbnailKey ?? null
					: null
				: dropImage ? null : existing?.thumbnailKey ?? null,
			firstSeen: existing?.firstSeen ?? this.today,
			lastSeen: this.today,
			seenCount: existing
				? existing.lastSeen === this.today
					? existing.seenCount
					: existing.seenCount + 1
				: 1,
			mergedInto: null,
		};
		this.events.set(id, record);
		this.dirtyEvents.add(id);
		if (existing) this.stats.matchedEvents += 1;
		else this.stats.newEvents += 1;
		return record;
	}

	// Resolves a stored event's locations against the current venue registry (including
	// merged-ID redirects and updated coordinates/names) so events.json matches venues.json.
	hydrateEventLocations(record) {
		if (!record) return [];
		if (Array.isArray(record.locations)) {
			return record.locations.filter(Boolean).map((location) => {
				const fields = location?.venue_id ? this.venueLocationFields(location.venue_id) : null;
				if (!fields) {
					return {
						name: location?.name ?? null,
						approximate_region: null,
						approximate_gps: null,
						approximate_nearest_mrt: null,
						google_maps_url: null,
						venue_id: null,
						venue_name: null,
					};
				}
				return { name: location?.name ?? fields.venue_name, ...fields };
			});
		}
		// Legacy v1 row (locations_json is null): reconstruct from venueIds, skipping missing
		// and deduplicating by canonical venue_id.
		const seenIds = new Set();
		const hydrated = [];
		for (const venueId of record.venueIds ?? []) {
			const fields = venueId ? this.venueLocationFields(venueId) : null;
			if (!fields || seenIds.has(fields.venue_id)) continue;
			seenIds.add(fields.venue_id);
			hydrated.push({ name: fields.venue_name, ...fields });
		}
		return hydrated;
	}

	// Active events already in the registry that were not seen in the current run. Dated
	// events stay until their dates pass however long ago a scrape last saw them: guides
	// mention long exhibitions once. Stale re-titled copies are retired by the duplicate
	// sweep that opens each run, not by age.
	// `listedIds` are events in the live feed: undated ones normally appear only in the run
	// that scraped them, so rebuilding the feed without a scrape must name them.
	getCarriedForwardEvents(seenEventIds = new Set(), listedIds = new Set()) {
		return [...this.events.values()]
			.filter(
				(record) =>
					!seenEventIds.has(record.id) &&
					!record.mergedInto &&
					!isHiddenByCheck(record) &&
					isEventActiveForPublication(record, this.today, { seenThisRun: listedIds.has(record.id) })
			)
			.sort(
				(a, b) =>
					b.lastSeen.localeCompare(a.lastSeen) ||
					(a.title ?? "").localeCompare(b.title ?? "") ||
					a.id.localeCompare(b.id)
			);
	}

	// Advance keys only for files confirmed in the uploaded archive. Retained images
	// can be absent from this run when both download and replacement search fail.
	setThumbnailKeys(keyForFilename, uploadedFilenames = new Set()) {
		for (const event of this.events.values()) {
			for (const name of files(event.enrichment?.images)) {
				if (!uploadedFilenames.has(name)) continue;
				event.enrichment.keys ??= {};
				event.enrichment.keys[name] = keyForFilename(name);
				this.dirtyEvents.add(event.id);
			}
			if (!event.thumbnail || !uploadedFilenames.has(event.thumbnail)) continue;
			const key = keyForFilename(event.thumbnail);
			if (event.thumbnailKey === key) continue;
			event.thumbnailKey = key;
			this.dirtyEvents.add(event.id);
		}
	}

	// ---------- persistence ----------

	buildCommitStatements() {
		const statements = [];
		for (const id of this.dirtyVenues) {
			const venue = this.venues.get(id);
			statements.push({
				sql: `INSERT INTO venues (id, name, region, lat, lng, nearest_mrt, maps_url, locate_attempts, first_seen, last_seen, merged_into)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET name = excluded.name, region = excluded.region, lat = excluded.lat,
lng = excluded.lng, nearest_mrt = excluded.nearest_mrt, maps_url = excluded.maps_url,
locate_attempts = excluded.locate_attempts, last_seen = excluded.last_seen, merged_into = excluded.merged_into`,
				params: [
					venue.id,
					venue.name,
					venue.region,
					venue.lat,
					venue.lng,
					venue.nearestMrt,
					venue.mapsUrl,
					venue.locateAttempts,
					venue.firstSeen,
					venue.lastSeen,
					venue.mergedInto,
				],
			});
		}
		for (const [alias, { venueId, rawName }] of this.newAliases) {
			statements.push({
				sql: "INSERT OR IGNORE INTO venue_aliases (alias, venue_id, raw_name, first_seen) VALUES (?, ?, ?, ?)",
				params: [alias, venueId, rawName, this.today],
			});
		}
		for (const id of this.dirtyEvents) {
			const event = this.events.get(id);
			statements.push({
				sql: `INSERT INTO events (id, title, title_key, description, datetime, opening_hours, date_start, date_end, daterange_json,
category_json, venue_ids_json, locations_json, sources_json, enrichment_json, eligibility_json, link, thumbnail, thumbnail_key, first_seen, last_seen, seen_count, merged_into, distinct_from_json)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET title = excluded.title, title_key = excluded.title_key,
description = excluded.description, datetime = excluded.datetime, opening_hours = excluded.opening_hours,
date_start = excluded.date_start, date_end = excluded.date_end, daterange_json = excluded.daterange_json,
category_json = excluded.category_json, venue_ids_json = excluded.venue_ids_json,
locations_json = excluded.locations_json, sources_json = excluded.sources_json, enrichment_json = excluded.enrichment_json,
eligibility_json = excluded.eligibility_json,
link = excluded.link, thumbnail = excluded.thumbnail, thumbnail_key = excluded.thumbnail_key,
first_seen = excluded.first_seen, last_seen = excluded.last_seen, seen_count = excluded.seen_count,
merged_into = excluded.merged_into, distinct_from_json = excluded.distinct_from_json`,
				params: [
					event.id,
					event.title,
					event.titleKey,
					event.description,
					event.datetime,
					event.openingHours ?? null,
					event.dateStart,
					event.dateEnd,
					event.daterange ? JSON.stringify(event.daterange) : null,
					JSON.stringify(event.category),
					JSON.stringify(event.venueIds),
					event.locations ? JSON.stringify(event.locations) : null,
					event.sources ? JSON.stringify(event.sources) : null,
					event.enrichment ? JSON.stringify(event.enrichment) : null,
					event.eligibility ? JSON.stringify(event.eligibility) : null,
					event.link,
					event.thumbnail,
					event.thumbnailKey,
					event.firstSeen,
					event.lastSeen,
					event.seenCount,
					event.mergedInto ?? null,
					event.distinctFrom?.length ? JSON.stringify(event.distinctFrom) : null,
				],
			});
		}
		statements.push({
			sql: "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			params: [SCHEMA_VERSION],
		});
		statements.push({
			sql: "INSERT INTO meta (key, value) VALUES ('last_run', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			params: [new Date().toISOString()],
		});
		return statements;
	}

	async commit() {
		const statements = this.buildCommitStatements();
		await this.executor.batch(statements);
		this.dirtyVenues.clear();
		this.newAliases.clear();
		this.dirtyEvents.clear();
		return statements.length;
	}
}
