import test from "node:test";
import assert from "node:assert/strict";
import { mergeProposal, guardRows } from "../lib/enrichment/backfill.js";
import { social } from "../lib/enrichment/links.js";

const original = {
	id: "e_example",
	title: "Show",
	link: "https://show.sg/event",
	thumbnail: "old.jpg",
	last_seen: "2026-11-01",
	source: [4],
};
const proposal = {
	...original,
	title: "Modified",
	link: "https://publisher.sg/article",
	links: { kind: "editorial" },
	images: [],
	socials: [],
};
test("backfill retains prior links, images and observation history on weak results", () => {
	const result = mergeProposal(original, proposal);
	for (const field of Object.keys(original)) assert.deepEqual(result[field], original[field]);
});
test("backfill only updates approved media fields and honours exclusions", () => {
	const p = {
		...proposal,
		links: { kind: "official", tickets: "https://example.org/buy" },
		images: [{ id: "a", cover: "new.webp" }],
	};
	const result = mergeProposal(original, p, { tickets: false });
	assert.equal(result.link, p.link);
	assert.equal(result.thumbnail, "new.webp");
	assert.equal(result.links.tickets, null);
	assert.equal(result.title, original.title);
	assert.equal(mergeProposal(original, p, { images: false }).thumbnail, original.thumbnail);
});
test("replay accepts planned state but refuses concurrent changes", () => {
	const state = new Map([[original.id, [original.link, "new.webp", null, null]]]);
	guardRows([original], [{ ...original, thumbnail: "new.webp" }], state, false);
	assert.throws(() => guardRows([original], [{ ...original, last_seen: "2026-12-10" }], state));
	assert.throws(() => guardRows([original], [{ ...original, link: "https://other.sg/" }], state));
});
test("embed codes lead to viewable posts and publisher accounts are ignored", () => {
	assert.equal(
		social("https://www.instagram.com/p/abc/embed/captioned/").url,
		"https://www.instagram.com/p/abc/",
	);
	assert.equal(social("https://www.youtube.com/embed/abc").url, "https://www.youtube.com/watch?v=abc");
	assert.equal(social("https://www.instagram.com/artsrepublic/"), null);
});

test("carried maintenance rotates limited work without touching observations", async () => {
	const { refreshCarried } = await import("../lib/enrichment/maintenance.js");
	const events = ["a", "b"].map((id) => ({ ...original, id, datetime: "Dec 2026" }));
	const registry = {
		events: new Map(events.map((e) => [e.id, { ...e, lastSeen: "2026-11-02", seenCount: 2 }])),
		dirtyEvents: new Set(),
	};
	const opts = {
		events,
		registry,
		limit: 1,
		enrich: async (item) => Object.assign(item, { link: "https://better.sg/", enrichment: { version: 1 } }),
	};
	await refreshCarried(opts);
	assert.deepEqual([...registry.dirtyEvents], ["a"]);
	await refreshCarried(opts);
	assert.deepEqual([...registry.dirtyEvents], ["a", "b"]);
	assert.equal(registry.events.get("a").lastSeen, "2026-11-02");
	assert.equal(registry.events.get("a").seenCount, 2);
	assert.equal(events[0].enrichment, undefined);
});

test("staged publication and rollback restore the exact feed and original registry fields", async (t) => {
	const { publishBackfill } = await import("../lib/enrichment/backfill.js");
	const { toIsoDate } = await import("../lib/registry/store.js");
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp((await import("node:os")).tmpdir() + "/backfill-test-");
	t.after(() => fs.rm(dir, { force: true, recursive: true }));
	const local = (name) => dir + "/" + name;
	const write = (name, data) => fs.writeFile(local(name), JSON.stringify(data));
	const read = async (name) => JSON.parse(await fs.readFile(local(name)));
	const row = { ...original, seen_count: 3, thumbnail_key: "archive/old.jpg", enrichment_json: null };
	const initial = { ...row };
	const objects = new Map([
		["latest/events.json", Buffer.from(JSON.stringify([original]))],
		["latest/old.jpg", Buffer.from("photo")],
	]);
	const get = async (key) => ({
		body: objects.get(key),
		etag: objects.get(key).equals(objects.get("original")) ? "v1" : "v2",
	});
	objects.set("original", objects.get("latest/events.json"));
	const client = {
		async send({ input }) {
			if (input.Body) {
				if (input.IfMatch) assert.equal(input.IfMatch, (await get(input.Key)).etag);
				objects.set(input.Key, input.Body);
				return {};
			}
			return { ETag: (await get(input.Key)).etag, ContentLength: objects.get(input.Key).length };
		},
	};
	const db = {
		all: async () => [{ name: "enrichment_json" }],
		batch: async (commands) => {
			for (const { params } of commands)
				[row.link, row.thumbnail, row.thumbnail_key, row.enrichment_json] = params;
		},
	};
	await fs.mkdir(local("results"));
	for (const name of ["sources", "venues", "generationTime", "snapshot"]) await write(name + ".json", {});
	await write("events.json", [original]);
	await write("registry.json", [row]);
	await write("etag.json", "v1");
	await write("results/" + original.id + ".json", {
		...proposal,
		links: { kind: "official" },
		enrichment: { version: 1 },
	});
	const run = (mode) =>
		publishBackfill({
			mode,
			local,
			read,
			write,
			client,
			db,
			get,
			eligible: [original],
			day: toIsoDate(),
			rows: async () => [row],
			exists: (name) =>
				fs.access(local(name)).then(
					() => true,
					() => false,
				),
			pool: async (items, n, fn) => Promise.all(items.map(fn)),
		});
	await run("review");
	await run("apply");
	await run("verify");
	assert.equal(row.link, proposal.link);
	await run("rollback");
	assert.deepEqual(row, initial);
	assert.deepEqual(objects.get("latest/events.json"), objects.get("original"));
});
