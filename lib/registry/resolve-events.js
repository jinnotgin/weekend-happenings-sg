import logger from "#lib/logger.js";
import { LLM_TASK_PREFERENCES, PROMPT_TEMPLATES } from "#lib/constants.js";
import { MATCHED_EVENTS_RESPONSE_SCHEMA } from "#lib/schemas/index.js";
import { normalizeEventTitle, tokenSimilarity } from "./normalize.js";
import { addDays, EVENT_MATCH_WINDOW_DAYS, isEventActiveForPublication, parseDisplayDate } from "./store.js";

// MATCH_EVENTS stage: decide which freshly consolidated events are ones we already know, so
// they keep their ID (and can reuse last run's date range and thumbnail).
//   - Candidates: registry events seen in the last 60 days that have not ended over a week ago.
//   - Auto-match: same normalised title, shared venue and unchanged datetime with a year.
//   - Unsure pairs (similar title, same title at different venues, or a shared venue with a
//     matching start or end date) go to one batched LLM call.
//   - Each stored event is claimed by at most one new event per run.
// Failures only cost reuse: an unmatched event simply gets a new ID.

const ENDED_GRACE_DAYS = 7;
const ASK_SCORE_SHARED_VENUE = 0.45;
const ASK_SCORE_NO_SHARED_VENUE = 0.6;
const MAX_CANDIDATES = 3;
const MAX_EVENTS_PER_CALL = 40;
const MAX_DESCRIPTION_CHARS = 200;

async function defaultLlm(prompt, options) {
	const { generateAndParseJson } = await import("#lib/llm-gateway.js");
	return generateAndParseJson(prompt, options);
}

function venueIdsOf(event) {
	return (event.locations ?? []).map((location) => location?.venue_id).filter(Boolean);
}

function venueNames(registry, venueIds) {
	return venueIds.map((id) => registry.getVenue(id)?.name).filter(Boolean);
}

export function candidatePool(registry) {
	const recentCutoff = addDays(registry.today, -EVENT_MATCH_WINDOW_DAYS);
	const endedCutoff = addDays(registry.today, -ENDED_GRACE_DAYS);
	return [...registry.events.values()].filter((stored) => {
		if (stored.mergedInto) return false;
		if (isEventActiveForPublication(stored, registry.today, { seenThisRun: false })) {
			return true;
		}
		return stored.lastSeen >= recentCutoff && (!stored.dateEnd || stored.dateEnd >= endedCutoff);
	});
}

// Absolute dates written in a raw datetime ("13 Nov 2026 – 3 Jan 2027", "Until 3 Jan 2027").
export function datesInText(text) {
	if (typeof text !== "string") return [];
	return [...text.matchAll(/\b(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+((?:19|20)\d{2})\b/g)]
		.map((match) => parseDisplayDate(`${match[1]} ${match[2].slice(0, 3)} ${match[3]}`))
		.filter(Boolean);
}

// Two date spans overlap; a missing bound counts as open-ended.
function spansOverlap(aStart, aEnd, bStart, bEnd) {
	if (!(aStart || aEnd) || !(bStart || bEnd)) return true;
	return !((aEnd && bStart && aEnd < bStart) || (bEnd && aStart && bEnd < aStart));
}

function sameDatetimeText(a, b) {
	const clean = (text) => (typeof text === "string" ? text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() : "");
	return Boolean(clean(a)) && clean(a) === clean(b);
}

function spanOfText(text) {
	const dates = datesInText(text).sort();
	return dates.length ? [dates[0], dates[dates.length - 1]] : [null, null];
}

function sharesDate(event, stored) {
	const dates = new Set([...datesInText(event.datetime), ...datesInText((event.daterange || []).join(" "))]);
	return Boolean((stored.dateEnd && dates.has(stored.dateEnd)) || (stored.dateStart && dates.has(stored.dateStart)));
}

// Returns { auto: storedId | null, ask: [{ stored, score }] } for one new event.
export function classifyCandidates(event, pool, registry) {
	const titleKey = normalizeEventTitle(event.title);
	const datetime = typeof event.datetime === "string" ? event.datetime.trim() : "";
	const venueIds = new Set(venueIdsOf(event).map((id) => registry.canonicalVenueId(id)));
	const scored = [];

	for (const stored of pool) {
		const storedVenues = new Set(stored.venueIds.map((id) => registry.canonicalVenueId(id)));
		const sharesVenue = [...venueIds].some((id) => id && storedVenues.has(id));
		// Repeated relative wording ("This weekend") can describe a different session
		// on each scrape, even when the title and venue are identical.
		const sameDatetime = /\b(19|20)\d{2}\b/.test(datetime) && datetime === stored.datetime?.trim();
		const sameTitle = titleKey.length > 0 && titleKey === stored.titleKey;
		const score = sameTitle ? 1 : tokenSimilarity(titleKey, stored.titleKey);

		let verdict = null;
		if (sameTitle && sharesVenue && sameDatetime) verdict = "auto";
		else if (sameTitle) verdict = "ask";
		else if (sharesVenue && score >= ASK_SCORE_SHARED_VENUE) verdict = "ask";
		// Re-titled editions of one event ("Monopoly Festive Experience" and "Life-sized
		// Monopoly board at Marina Square") share few words but keep their venue and dates.
		else if (sharesVenue && score > 0 && sharesDate(event, stored)) verdict = "ask";
		else if (score >= ASK_SCORE_NO_SHARED_VENUE) verdict = "ask";

		if (verdict) scored.push({ stored, score, verdict, sharesVenue });
	}

	scored.sort((a, b) => b.score - a.score || Number(b.sharesVenue) - Number(a.sharesVenue));
	const auto = scored.find((item) => item.verdict === "auto");
	return {
		auto: auto?.stored.id ?? null,
		autoScore: auto?.score ?? 0,
		ask: auto ? [] : scored.slice(0, MAX_CANDIDATES),
	};
}

async function askLlm(items, registry, llm) {
	const decisions = new Map();
	for (let index = 0; index < items.length; index += MAX_EVENTS_PER_CALL) {
		const batch = items.slice(index, index + MAX_EVENTS_PER_CALL);
		const prompt = JSON.stringify({
			events: batch.map(({ key, event, candidates }) => ({
				key,
				title: event.title,
				description:
					typeof event.description === "string"
						? event.description.slice(0, MAX_DESCRIPTION_CHARS)
						: null,
				datetime: event.datetime ?? null,
				daterange: event.daterange ?? null,
				venues: venueNames(registry, venueIdsOf(event)),
				candidates: candidates.map(({ stored }) => ({
					id: stored.id,
					title: stored.title,
					description:
						typeof stored.description === "string"
							? stored.description.slice(0, MAX_DESCRIPTION_CHARS)
							: null,
					datetime: stored.datetime,
					daterange: stored.daterange,
					venues: venueNames(registry, stored.venueIds),
				})),
			})),
		});
		try {
			const { parsedJson } = await llm(prompt, {
				systemMessage: PROMPT_TEMPLATES.MATCH_EVENTS_SYSTEM_MESSAGE,
				responseSchema: { name: "MatchedEvents", schema: MATCHED_EVENTS_RESPONSE_SCHEMA },
				preferenceOrder: LLM_TASK_PREFERENCES.REGISTRY_MATCHING.ORDERED,
			});
			for (const match of Array.isArray(parsedJson?.matches) ? parsedJson.matches : []) {
				const item = batch.find(({ key }) => key === match?.key);
				if (!item) continue;
				// null: the model judged it none of the candidates. An ID outside the list is
				// ignored rather than read as a verdict.
				if (!match.event_id) decisions.set(item.key, null);
				else if (item.candidates.some(({ stored }) => stored.id === match.event_id))
					decisions.set(item.key, match.event_id);
			}
		} catch (error) {
			logger.warn("MATCH_EVENTS: LLM matching failed; treating unsure events as new", {
				errorMessage: error?.message,
				batchSize: batch.length,
			});
		}
	}
	return decisions;
}

// Consolidation can return two copies of one event whose titles differ only in case or
// punctuation. Both would otherwise compete for the same stored identity, and the loser
// would be saved as a new event. Merge them first: same normalised title and a shared
// venue (or no venue on either side).
export function mergeSameTitleEvents(events, registry = null) {
	const canonical = (id) => (registry ? registry.canonicalVenueId(id) ?? id : id);
	const kept = [];
	let merged = 0;
	for (const event of events) {
		const key = normalizeEventTitle(event?.title);
		const venues = new Set(venueIdsOf(event).map(canonical));
		const twin = key
			? kept.find((other) => {
					if (normalizeEventTitle(other.title) !== key) return false;
					// Separate sessions of a recurring event keep their own entries. Dates without
					// a year ("Fri, 5 Dec") are not read, so unread dates must match as text.
					const spans = [spanOfText(event.datetime), spanOfText(other.datetime)];
					const sameText =
						sameDatetimeText(event.datetime, other.datetime) || (!event.datetime && !other.datetime);
					if (!spans.every(([start]) => start) && !sameText) return false;
					if (!sameText && !spansOverlap(...spans[0], ...spans[1])) return false;
					const otherVenues = venueIdsOf(other).map(canonical);
					if (venues.size || otherVenues.length) return otherVenues.some((id) => venues.has(id));
					// No resolved venue on either side: the place names must agree instead.
					const places = (item) => new Set((item.locations || []).map((l) => normalizeEventTitle(l?.name)).filter(Boolean));
					const mine = places(event);
					const theirs = places(other);
					if (!mine.size && !theirs.size) return true;
					return [...theirs].some((name) => mine.has(name));
				})
			: null;
		if (!twin) {
			kept.push(event);
			continue;
		}
		merged += 1;
		twin.source = [...new Set([...(twin.source || []), ...(event.source || [])])];
		if ((event.description || "").length > (twin.description || "").length) twin.description = event.description;
		if (!twin.datetime && event.datetime) twin.datetime = event.datetime;
		twin.category = [...new Set([...(twin.category || []), ...(event.category || [])])];
	}
	if (merged > 0) logger.info("MATCH_EVENTS: merged same-title events within this run", { merged });
	return kept;
}

// Retires duplicate identities already in the registry: the same event saved under
// several IDs because earlier runs titled it differently. Same normalised title at a
// shared venue merges directly; a shared venue with a matching date goes to the same
// LLM check that matching uses. The most recently seen copy survives.
export async function consolidateRegistryDuplicates(registry, { llm = defaultLlm } = {}) {
	const live = [...registry.events.values()].filter(
		(record) => !record.mergedInto && isEventActiveForPublication(record, registry.today, { seenThisRun: false }),
	);
	live.sort(
		(a, b) =>
			b.lastSeen.localeCompare(a.lastSeen) ||
			(b.seenCount ?? 0) - (a.seenCount ?? 0) ||
			a.id.localeCompare(b.id),
	);
	const venuesOf = (record) => new Set((record.venueIds || []).map((id) => registry.canonicalVenueId(id) ?? id));
	const auto = [];
	const askItems = [];
	live.forEach((record, index) => {
		const venues = venuesOf(record);
		const candidates = [];
		for (const other of live.slice(0, index)) {
			if (registry.areEventsDistinct(record.id, other.id)) continue;
			const sharesVenue = [...venuesOf(other)].some((id) => venues.has(id));
			if (!sharesVenue) continue;
			const overlapping = spansOverlap(record.dateStart, record.dateEnd, other.dateStart, other.dateEnd);
			if (!overlapping) continue;
			const sameTitle = Boolean(record.titleKey) && record.titleKey === other.titleKey;
			// Generic titles ("Guided Tour") recur at big venues, so a matching title merges
			// unasked only when the dates match exactly too. Anything less goes to the model.
			if (sameTitle && record.dateStart === other.dateStart && record.dateEnd === other.dateEnd) {
				auto.push({ from: record, into: other });
				return;
			}
			const score = sameTitle ? 1 : tokenSimilarity(record.titleKey, other.titleKey);
			const sameDates =
				(record.dateEnd && record.dateEnd === other.dateEnd) ||
				(record.dateStart && record.dateStart === other.dateStart);
			if (score >= ASK_SCORE_SHARED_VENUE || (score > 0 && sameDates)) candidates.push({ stored: other, score });
		}
		if (candidates.length) {
			candidates.sort((a, b) => b.score - a.score);
			askItems.push({ key: `d${index + 1}`, event: record, candidates: candidates.slice(0, MAX_CANDIDATES) });
		}
	});

	let merged = 0;
	const retired = new Set();
	const merge = (from, into) => {
		if (retired.has(from.id) || from.mergedInto) return;
		const target = registry.canonicalEventId(into.id);
		if (!target || target === from.id) return;
		registry.mergeEvent(from.id, target);
		retired.add(from.id);
		merged += 1;
		logger.info("MATCH_EVENTS: merged duplicate registry event", {
			duplicateId: from.id,
			duplicateTitle: from.title,
			survivorId: target,
			survivorTitle: registry.events.get(target)?.title,
		});
	};
	for (const { from, into } of auto) merge(from, into);

	const open = askItems.filter(({ event }) => !retired.has(event.id));
	const decisions = open.length > 0 ? await askLlm(open.map((item) => ({ ...item, event: asEvent(item.event) })), registry, llm) : new Map();
	let remembered = 0;
	for (const item of open) {
		if (!decisions.has(item.key)) continue; // no answer (outage or omitted): ask again next run
		const storedId = decisions.get(item.key);
		if (storedId) {
			merge(item.event, registry.events.get(storedId));
			continue;
		}
		// "None of these" is remembered so the same pairs are not asked about every run.
		for (const { stored } of item.candidates) registry.markEventsDistinct(item.event.id, stored.id);
		remembered += item.candidates.length;
	}
	logger.info("MATCH_EVENTS: registry duplicate sweep completed", {
		live: live.length,
		autoMerged: auto.length,
		askedLlm: open.length,
		rememberedDistinct: remembered,
		merged,
	});
	return merged;
}

// A stored record in the shape askLlm expects for its "event" side.
function asEvent(record) {
	return {
		title: record.title,
		description: record.description,
		datetime: record.datetime,
		daterange: record.daterange,
		locations: (record.venueIds || []).map((venue_id) => ({ venue_id })),
	};
}

// Returns Map(event object -> stored event record) for events that match a known event.
// Does not write to the registry; call registry.upsertEvent once enrichment is done.
export async function matchEventsToRegistry(events, registry, { llm = defaultLlm } = {}) {
	const pool = candidatePool(registry);
	const matches = new Map();
	const claimed = new Set();
	const autoProposals = [];
	const askItems = [];

	events.forEach((event, index) => {
		const { auto, autoScore, ask } = classifyCandidates(event, pool, registry);
		if (auto) autoProposals.push({ event, storedId: auto, score: autoScore });
		else if (ask.length > 0) askItems.push({ key: `e${index + 1}`, event, candidates: ask });
	});

	// Best auto matches claim first, so two new events can't share one identity.
	autoProposals.sort((a, b) => b.score - a.score);
	for (const { event, storedId } of autoProposals) {
		if (claimed.has(storedId)) continue;
		claimed.add(storedId);
		matches.set(event, registry.events.get(storedId));
	}

	const openAsks = askItems
		.map((item) => ({
			...item,
			candidates: item.candidates.filter(({ stored }) => !claimed.has(stored.id)),
		}))
		.filter((item) => item.candidates.length > 0);

	const decisions = openAsks.length > 0 ? await askLlm(openAsks, registry, llm) : new Map();
	for (const item of openAsks) {
		const storedId = decisions.get(item.key);
		if (!storedId || claimed.has(storedId)) continue;
		claimed.add(storedId);
		matches.set(item.event, registry.events.get(storedId));
	}

	logger.info("MATCH_EVENTS: completed", {
		events: events.length,
		pool: pool.length,
		autoMatched: autoProposals.length,
		askedLlm: openAsks.length,
		matched: matches.size,
	});
	return matches;
}

// Reuse rules for expensive enrichment, given a matched stored event.
// Date range: only when the raw datetime text is unchanged AND absolute (has a year), since
// relative text ("Every Saturday") is resolved against today's date.
export function reusableDateRange(event, stored) {
	if (!stored || !Array.isArray(stored.daterange) || stored.daterange.length !== 2) return null;
	const current = typeof event.datetime === "string" ? event.datetime.trim() : "";
	const previous = typeof stored.datetime === "string" ? stored.datetime.trim() : "";
	if (!current || current !== previous) return null;
	if (!/\b(19|20)\d{2}\b/.test(current)) return null;
	return stored.daterange;
}
