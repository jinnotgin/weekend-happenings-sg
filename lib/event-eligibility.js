import { createHash } from "node:crypto";
import logger from "#lib/logger.js";
import { LLM_TASK_PREFERENCES, PROMPT_TEMPLATES } from "#lib/constants.js";
import { CHECKED_EVENTS_RESPONSE_SCHEMA, EVENT_KINDS } from "#lib/schemas/index.js";

// CHECK_EVENTS stage: is this listing something a visitor can go to?
// The model only labels what each item is; the labels below that keep an item off the site
// are decided here. An item without a usable answer (outage, omitted key) is kept.
const HIDDEN_KINDS = new Set(["not_open_yet", "request", "notice"]);
// Part of the saved key: raise it when the prompt or kinds change, so stored events are
// checked again.
const CHECK_VERSION = 1;
const BATCH_SIZE = 30;
const CONCURRENCY = 3;
const MAX_DESCRIPTION_CHARS = 250;

async function defaultLlm(prompt, options) {
	const { generateAndParseJson } = await import("#lib/llm-gateway.js");
	return generateAndParseJson(prompt, options);
}

const text = (value) => (typeof value === "string" ? value.trim() : "");

export function eligibilityKey(event) {
	const parts = [CHECK_VERSION, text(event?.title), text(event?.description), text(event?.datetime)];
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

export function isHiddenByCheck(record) {
	return record?.eligibility?.hidden === true && record.eligibility.key === eligibilityKey(record);
}

function displayDate(isoDate) {
	return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString("en-GB", {
		day: "2-digit",
		month: "short",
		year: "numeric",
		timeZone: "UTC",
	});
}

// Returns Map(event -> { key, kind, reason, hidden, checked }). Never throws.
// `sourceUrls(event)` supplies the pages an event came from.
export async function checkEvents(events, { today, llm = defaultLlm, sourceUrls = () => [] }) {
	const verdicts = new Map();
	const batches = [];
	for (let i = 0; i < events.length; i += BATCH_SIZE) batches.push(events.slice(i, i + BATCH_SIZE));

	async function run(batch) {
		const byKey = new Map(batch.map((event, index) => [`c${index + 1}`, event]));
		const prompt = JSON.stringify({
			events: [...byKey].map(([key, event]) => ({
				key,
				title: event.title,
				description: text(event.description).slice(0, MAX_DESCRIPTION_CHARS) || null,
				datetime: event.datetime ?? null,
				venues: (event.locations ?? []).map((location) => location?.name).filter(Boolean).slice(0, 3),
				categories: event.category ?? [],
				source_urls: sourceUrls(event).filter(Boolean).slice(0, 2),
			})),
		});
		try {
			const { parsedJson } = await llm(prompt, {
				systemMessage: PROMPT_TEMPLATES.CHECK_EVENTS_SYSTEM_MESSAGE.replace("{todayDate}", displayDate(today)),
				responseSchema: { name: "CheckedEvents", schema: CHECKED_EVENTS_RESPONSE_SCHEMA },
				preferenceOrder: LLM_TASK_PREFERENCES.CHECK_EVENTS.ORDERED,
			});
			for (const result of Array.isArray(parsedJson?.results) ? parsedJson.results : []) {
				const event = byKey.get(result?.key);
				if (!event || !EVENT_KINDS.includes(result.kind)) continue;
				verdicts.set(event, {
					key: eligibilityKey(event),
					kind: result.kind,
					reason: text(result.reason).slice(0, 160),
					hidden: HIDDEN_KINDS.has(result.kind),
					checked: today,
				});
			}
		} catch (error) {
			logger.warn("CHECK_EVENTS: check unavailable; keeping these events", {
				batchSize: batch.length,
				errorMessage: error?.message,
			});
		}
	}

	const queue = [...batches];
	await Promise.all(
		Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
			while (queue.length) await run(queue.shift());
		}),
	);
	return verdicts;
}

function logHidden(events, stage) {
	for (const event of events) {
		const { kind, reason } = event.eligibility;
		logger.info(`CHECK_EVENTS: left out "${event.title}" (${kind}: ${reason})`, { stage, kind, reason });
	}
}

// Freshly merged events: returns those to continue with, each carrying its verdict.
export async function removeNonEvents(events, { sources = [], ...options }) {
	const sourceUrls = (event) => (event.source ?? []).map((index) => sources[index]?.url);
	const verdicts = await checkEvents(events, { ...options, sourceUrls });
	for (const [event, verdict] of verdicts) event.eligibility = verdict;
	const hidden = events.filter((event) => event.eligibility?.hidden);
	logHidden(hidden, "scraped");
	logger.info("CHECK_EVENTS: scraped events checked", {
		total: events.length,
		answered: verdicts.size,
		leftOut: hidden.length,
	});
	return events.filter((event) => !event.eligibility?.hidden);
}

// Saved events about to be carried forward: each is checked once, then again only when its
// title, description or dates change. Verdicts are stored; hidden events stay in the
// registry but are not published.
export async function checkCarriedEvents(registry, seenEventIds, { listedIds, ...options } = {}) {
	const pending = registry
		.getCarriedForwardEvents(seenEventIds, listedIds)
		.filter((record) => record.eligibility?.key !== eligibilityKey(record));
	if (pending.length === 0) return { checked: 0, unanswered: 0, hidden: [] };
	const verdicts = await checkEvents(pending, {
		...options,
		today: registry.today,
		sourceUrls: (record) => [record.link, ...(record.sources ?? []).map((source) => source.url)],
	});
	for (const [record, verdict] of verdicts) {
		record.eligibility = verdict;
		registry.dirtyEvents.add(record.id);
	}
	const hidden = pending.filter((record) => record.eligibility?.hidden);
	logHidden(hidden, "carried");
	logger.info("CHECK_EVENTS: carried events checked", {
		total: pending.length,
		answered: verdicts.size,
		leftOut: hidden.length,
	});
	return { checked: pending.length, unanswered: pending.length - verdicts.size, hidden };
}
