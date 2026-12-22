import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eligibilityKey } from "../lib/event-eligibility.js";
import { createSqliteExecutor } from "../lib/registry/executors.js";
import { loadLiveFeed } from "../lib/registry/live-feed.js";
import { feedProblems, rebuildFeed } from "../lib/registry/rebuild-feed.js";
import { Registry } from "../lib/registry/store.js";

async function setup(t) {
	const db = await createSqliteExecutor(":memory:");
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rebuild-"));
	t.after(async () => {
		db.close();
		await fs.rm(dir, { recursive: true, force: true });
	});
	const registry = await Registry.open({ executor: db, today: "2026-12-22" });
	const add = (title, extra = {}) => {
		const record = registry.upsertEvent({ title, datetime: "1 Dec 2026 – 6 Jan 2027", daterange: ["01 Dec 2026", "06 Jan 2027"], thumbnail: `${title}.jpg`, ...extra }, null, {
			sources: [{ title: "Guide", url: "https://example.com/guide" }],
		});
		record.thumbnailKey = `archive-1/${title}.jpg`;
		return record;
	};
	return { registry, dir, add };
}
const save = async (_key, file) => {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, "image");
	return true;
};

test("a rebuild keeps undated live events, order and sources, and drops hidden ones", async (t) => {
	const { registry, dir, add } = await setup(t);
	const undated = { datetime: null, daterange: null };
	const a = add("A");
	const hidden = add("Survey");
	const open = add("Undated", undated);
	const stale = add("Stale undated", undated);
	const z = add("Z");
	hidden.eligibility = { key: eligibilityKey(hidden), kind: "request", hidden: true };
	const live = {
		events: [z, hidden, open, a].map(({ id, title, thumbnail }) => ({ id, title, thumbnail })),
		sources: [{ title: "No events here", url: "https://example.com/empty" }, { title: "Guide", url: "https://example.com/guide" }],
	};
	const result = await rebuildFeed({ registry, live, dir, download: save });
	assert.deepEqual(result.events.map((e) => e.title), ["Z", "Undated", "A"]);
	assert.deepEqual(result.removed.map((e) => e.title), ["Survey"]);
	assert.deepEqual([result.added, result.imageChanged, result.lostImages], [[], [], []]);
	assert.ok(!result.events.some(({ id }) => id === stale.id), "undated events not on the site stay off it");
	const read = async (name) => JSON.parse(await fs.readFile(path.join(dir, name), "utf8"));
	const sources = await read("sources.json");
	assert.equal(sources.length, 2);
	assert.equal(sources[(await read("events.json"))[0].source[0]].url, "https://example.com/guide");
	assert.deepEqual((await fs.readdir(dir)).sort(), ["A.jpg", "Undated.jpg", "Z.jpg", "event-redirects.json", "events.json", "generationTime.json", "sources.json", "venues.json"]);
});

test("images fall back to the live copy; a missing one blocks publication", async (t) => {
	const { registry, dir, add } = await setup(t);
	const one = add("One");
	const live = { events: [{ id: one.id, title: "One", thumbnail: "One.jpg" }], sources: [] };
	const fallback = await rebuildFeed({ registry, live, dir, download: async (key, file) => key.startsWith("latest/") && save(key, file) });
	assert.equal(fallback.events[0].thumbnail, "One.jpg");
	assert.deepEqual(feedProblems(fallback, live), []);
	const missing = await rebuildFeed({ registry, live, dir, download: async () => false });
	assert.match(feedProblems(missing, live).join(), /could not be downloaded: One/);
});

test("image review only touches images from before the current rules, and unused files are removed", async (t) => {
	const { registry, dir, add } = await setup(t);
	const old = add("Old");
	const reviewed = add("Reviewed");
	reviewed.enrichment = { thumbnailReviewed: "Reviewed.jpg" };
	const live = { events: [old, reviewed].map(({ id, title, thumbnail }) => ({ id, title, thumbnail })), sources: [] };
	let seen;
	const result = await rebuildFeed({
		registry, live, dir, download: save, reviewImages: true,
		refresh: async ({ events, limit }) => {
			seen = events.map((e) => e.title);
			assert.equal(limit, 1);
			events[0].thumbnail = null;
		},
	});
	assert.deepEqual(seen, ["Old"]);
	assert.deepEqual(result.imageChanged.map((e) => e.title), ["Old"]);
	assert.deepEqual(feedProblems(result, live), [], "a deliberate removal is not a lost image");
	assert.ok(!(await fs.readdir(dir)).includes("Old.jpg"));
});

test("a feed that loses too many events is not published, nor one built without the live feed", async () => {
	const live = { events: Array.from({ length: 10 }, (_, id) => ({ id })) };
	assert.equal(feedProblems({ events: [{}], removed: live.events.slice(0, 2), lostImages: [] }, live).length, 0);
	assert.equal(feedProblems({ events: [{}], removed: live.events.slice(0, 3), lostImages: [] }, live).length, 1);
	assert.equal(feedProblems({ events: [], removed: [], lostImages: [] }, live).length, 1);
	await assert.rejects(loadLiveFeed(async () => false), /Unable to read the live/);
});
