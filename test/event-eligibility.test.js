import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { checkCarriedEvents, removeNonEvents } from "../lib/event-eligibility.js";
import { reviewStoredImage } from "../lib/enrichment/images.js";
import { createEnricher } from "../lib/enrichment/index.js";
import { refreshCarried } from "../lib/enrichment/maintenance.js";
import { compilePublicEvents } from "../lib/registry/compile-events.js";
import { createSqliteExecutor } from "../lib/registry/executors.js";
import { Registry } from "../lib/registry/store.js";

const today = "2026-12-22";
const survey = { title: "Public Perception Survey", description: "A survey.", datetime: "18 Sep 2026 – 6 Jan 2027", daterange: ["18 Sep 2026", "06 Jan 2027"], locations: [], source: [0] };
const show = { title: "Winter Show", description: "A show.", datetime: "20 Dec 2026 – 6 Jan 2027", daterange: ["20 Dec 2026", "06 Jan 2027"], locations: [], source: [0] };
const label = (kinds, seen = []) => async (prompt) => {
	const { events } = JSON.parse(prompt);
	seen.push(...events);
	return { parsedJson: { results: events.filter((e) => kinds[e.title]).map((e) => ({ key: e.key, reason: "r", kind: kinds[e.title] })) } };
};
async function memoryRegistry(t, executor) {
	const db = executor ?? (await createSqliteExecutor(":memory:"));
	if (!executor) t.after(() => db.close());
	return { db, registry: await Registry.open({ executor: db, today }) };
}

test("surveys, notices and unopened places are left out; the model sees dates and sources", async () => {
	const seen = [];
	const items = [survey, show, { ...show, title: "Hub" }, { ...show, title: "Rule change" }, { ...show, title: "Park" }].map((e) => ({ ...e }));
	const kept = await removeNonEvents(items, {
		today,
		sources: [{ url: "https://example.com/a" }],
		llm: label({ "Public Perception Survey": "request", "Winter Show": "activity", Hub: "not_open_yet", "Rule change": "notice", Park: "permanent_place" }, seen),
	});
	assert.deepEqual(kept.map((e) => e.title), ["Winter Show", "Park"]);
	assert.equal(seen[0].datetime, survey.datetime);
	assert.deepEqual(seen[0].source_urls, ["https://example.com/a"]);
});

test("an outage, a missing answer or an unknown label keeps the event", async () => {
	const items = () => [{ ...survey }, { ...show }];
	assert.equal((await removeNonEvents(items(), { today, llm: async () => { throw new Error("down"); } })).length, 2);
	assert.equal((await removeNonEvents(items(), { today, llm: label({}) })).length, 2);
	assert.equal((await removeNonEvents(items(), { today, llm: label({ "Public Perception Survey": "banana" }) })).length, 2);
});

test("carried events are checked once, the verdict is saved, and a change is checked again", async (t) => {
	const { db, registry } = await memoryRegistry(t);
	const { id } = registry.upsertEvent({ ...survey });
	registry.upsertEvent({ ...show });
	const kinds = { "Public Perception Survey": "request", "Winter Show": "activity" };
	const first = [];
	await checkCarriedEvents(registry, new Set(), { llm: label(kinds, first) });
	assert.equal(first.length, 2);
	await registry.commit();

	const reopened = (await memoryRegistry(t, db)).registry;
	const again = [];
	await checkCarriedEvents(reopened, new Set(), { llm: label(kinds, again) });
	assert.equal(again.length, 0, "no repeat calls for unchanged events");
	const { events } = await compilePublicEvents({ registry: reopened, scrapedEvents: [] });
	assert.deepEqual(events.map((e) => e.title), ["Winter Show"]);
	assert.ok(!("eligibility" in events[0]));

	reopened.events.get(id).description = "Now a roadshow with booths.";
	await checkCarriedEvents(reopened, new Set(), { llm: label({ "Public Perception Survey": "activity" }, again) });
	assert.equal(again.length, 1);
	assert.equal(reopened.getCarriedForwardEvents().length, 2);
});

test("stored images are kept, dropped or left undecided by the current rules", async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "review-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const write = async (name, width, height) => {
		await sharp({ create: { width, height, channels: 3, background: "teal" } }).png().toFile(path.join(dir, name));
		return path.join(dir, name);
	};
	const big = await write("big.png", 1200, 675);
	const icon = await write("icon.png", 117, 117);
	assert.equal(await reviewStoredImage(show, big, async () => [{ id: 1 }]), true);
	assert.equal(await reviewStoredImage(show, big, async () => []), false);
	assert.equal(await reviewStoredImage(show, big, async () => null), null, "provider outage");
	assert.equal(await reviewStoredImage(show, icon, async () => [{ id: 1 }]), false, "too small");
	assert.equal(await reviewStoredImage(show, path.join(dir, "missing.png"), async () => []), null);
});

test("a rejected old image is removed for good and triggers a wider search; an approved one is not re-judged", async (t) => {
	const { db, registry } = await memoryRegistry(t);
	const record = registry.upsertEvent({ ...show, thumbnail: "old.jpg" });
	record.thumbnailKey = "archive/old.jpg";
	let reviews = 0;
	let imageSearches = 0;
	const enricher = (verdict) =>
		createEnricher({
			dir: "/unused",
			download: async () => true,
			search: async () => ({ items: [] }),
			imageSearch: async () => { imageSearches += 1; return []; },
			load: async () => null,
			gallery: async () => [],
			reviewImage: async () => { reviews += 1; return verdict; },
		});
	const published = () => ({ ...show, id: record.id, thumbnail: "old.jpg" });
	const refresh = (item, verdict) => refreshCarried({ events: [item], registry, dir: "/unused", enrich: enricher(verdict) });

	const undecided = published();
	await refresh(undecided, null);
	assert.equal(undecided.thumbnail, "old.jpg", "an outage keeps the image");
	await refresh(published(), true);
	await refresh(published(), false);
	assert.equal(reviews, 2, "approval is remembered");
	assert.equal(record.thumbnail, "old.jpg");
	assert.equal(imageSearches, 0);

	delete record.enrichment.thumbnailReviewed;
	const rejected = published();
	await refresh(rejected, false);
	assert.equal(rejected.thumbnail, null);
	assert.equal(imageSearches, 1);
	await registry.commit();
	assert.equal((await Registry.open({ executor: db, today })).events.get(record.id).thumbnail, null);

	// The same through a fresh scrape, where a null thumbnail normally keeps the saved one.
	const saved = registry.upsertEvent({ ...show, title: "Fresh", thumbnail: "bad.jpg" });
	const event = { ...show, title: "Fresh" };
	saved.thumbnailKey = "archive/bad.jpg";
	await enricher(false)(event, saved, []);
	assert.equal(registry.upsertEvent(event, saved.id).thumbnail, null);
});

test("far-off events stay listed: date filtering is the frontend's job", async (t) => {
	const { registry } = await memoryRegistry(t);
	const far = { ...show, title: "Far concert", datetime: "15 Nov 2027", daterange: ["15 Nov 2027", "15 Nov 2027"] };
	const { events } = await compilePublicEvents({ registry, scrapedEvents: [far] });
	assert.equal(events.length, 1);
	assert.ok(!("eligibility" in events[0]));
	assert.equal(registry.getCarriedForwardEvents().length, 1);
});

test("submission competitions are left out", async () => {
	const kept = await removeNonEvents([{ ...show, title: "Sticker design competition" }], { today, llm: label({ "Sticker design competition": "request" }) });
	assert.equal(kept.length, 0);
});
