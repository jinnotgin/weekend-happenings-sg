import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { createSqliteExecutor } from "../lib/registry/executors.js";
import { Registry } from "../lib/registry/store.js";
import {
	consolidateRegistryDuplicates,
	datesInText,
	matchEventsToRegistry,
	mergeSameTitleEvents,
} from "../lib/registry/resolve-events.js";
import { compilePublicEvents } from "../lib/registry/compile-events.js";
import { buildGallery } from "../lib/enrichment/images.js";
import { createEnricher } from "../lib/enrichment/index.js";
import { parsePage } from "../lib/enrichment/page.js";

const noMatches = (prompt) =>
	Promise.resolve({ parsedJson: { matches: JSON.parse(prompt).events.map((e) => ({ key: e.key, event_id: null })) } });
const firstCandidate = (prompt) =>
	Promise.resolve({
		parsedJson: { matches: JSON.parse(prompt).events.map((e) => ({ key: e.key, event_id: e.candidates[0].id })) },
	});

const monopoly = (title) => ({
	title,
	datetime: "Until 3 Jan 2027",
	daterange: ["13 Nov 2026", "03 Jan 2027"],
});

test("raw datetimes yield absolute dates", () => {
	assert.deepEqual(datesInText("13 Nov 2026 – 3 Jan 2027"), ["2026-11-13", "2027-01-03"]);
	assert.deepEqual(datesInText("Until 3 January 2027"), ["2027-01-03"]);
	assert.deepEqual(datesInText("Every Saturday"), []);
});

test("a re-titled event at the same venue with the same end date is checked with the model", async () => {
	const executor = await createSqliteExecutor(":memory:");
	const registry = await Registry.open({ executor, today: "2026-12-17" });
	const square = registry.createVenue("Marina Square");
	const stored = registry.upsertEvent({
		...monopoly("Life-sized Monopoly board at Marina Square"),
		locations: [{ venue_id: square.id }],
	});
	const renamed = { ...monopoly("Monopoly Festive Experience"), locations: [{ venue_id: square.id }] };
	let asked = 0;
	const matches = await matchEventsToRegistry([renamed], registry, {
		llm: (prompt) => {
			asked += JSON.parse(prompt).events.length;
			return firstCandidate(prompt);
		},
	});
	assert.equal(asked, 1);
	assert.equal(matches.get(renamed)?.id, stored.id);
	const record = registry.upsertEvent(renamed, stored.id);
	assert.equal(record.title, "Life-sized Monopoly board at Marina Square", "saved title is kept");
});

test("an unrelated event at the same venue is not sent to the model", async () => {
	const registry = await Registry.open({ executor: await createSqliteExecutor(":memory:"), today: "2026-12-17" });
	const square = registry.createVenue("Marina Square");
	registry.upsertEvent({ ...monopoly("Sesame Street Magical Art World"), locations: [{ venue_id: square.id }] });
	let asked = 0;
	await matchEventsToRegistry([{ ...monopoly("Monopoly Festive Experience"), locations: [{ venue_id: square.id }] }], registry, {
		llm: (prompt) => {
			asked += 1;
			return noMatches(prompt);
		},
	});
	assert.equal(asked, 0);
});

test("same-title copies in one run merge, separate sessions do not", () => {
	const venue = [{ venue_id: "v_acm" }];
	const events = mergeSameTitleEvents([
		{ title: "Sacred Caves: Dunhuang, Buddhism and the Silk Road", datetime: "25 Sep 2026 – 7 Mar 2027", locations: venue, source: [1] },
		{ title: "Sacred Caves: Dunhuang, Buddhism, And The Silk Road", datetime: "25 Sep 2026 – 7 Mar 2027", locations: venue, source: [4], description: "A longer description of the exhibition" },
		{ title: "Farmers Market", datetime: "6 Dec 2026", locations: venue },
		{ title: "Farmers Market", datetime: "20 Dec 2026", locations: venue },
	]);
	assert.equal(events.length, 3);
	assert.deepEqual(events[0].source, [1, 4]);
	assert.equal(events[0].description, "A longer description of the exhibition");
});

test("existing duplicates merge into the latest copy, which inherits an image, and leave the feed", async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dupes-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const executor = await createSqliteExecutor(":memory:");
	const run1 = await Registry.open({ executor, today: "2026-12-10" });
	const square = run1.createVenue("Marina Square");
	const acm = run1.createVenue("Asian Civilisations Museum");
	const at = (venue) => [{ venue_id: venue.id }];
	const old = run1.upsertEvent({ ...monopoly("Life-sized Monopoly board at Marina Square"), locations: at(square), thumbnail: "board-960.webp" });
	run1.setThumbnailKeys((name) => `archive-1/${name}`, new Set(["board-960.webp"]));
	const caves = { datetime: "25 Sep 2026 – 7 Mar 2027", daterange: ["25 Sep 2026", "07 Mar 2027"], locations: at(acm) };
	const cavesA = run1.upsertEvent({ title: "Sacred Caves: Dunhuang, Buddhism and the Silk Road", ...caves });
	await run1.commit();

	const run2 = await Registry.open({ executor, today: "2026-12-15" });
	const latest = run2.upsertEvent({ ...monopoly("Monopoly Festive Experience"), locations: at(square) });
	const cavesB = run2.upsertEvent({ title: "Sacred Caves: Dunhuang, Buddhism, And The Silk Road", ...caves });
	run2.upsertEvent({ ...monopoly("Sesame Street Magical Art World"), locations: at(square) });
	await run2.commit();

	const run3 = await Registry.open({ executor, today: "2026-12-17" });
	const merged = await consolidateRegistryDuplicates(run3, { llm: firstCandidate });
	assert.equal(merged, 2);
	assert.equal(run3.events.get(old.id).mergedInto, latest.id);
	assert.equal(run3.events.get(cavesA.id).mergedInto, cavesB.id);
	assert.equal(run3.events.get(latest.id).thumbnail, "board-960.webp", "survivor takes the duplicate's image");
	assert.equal(run3.events.get(latest.id).firstSeen, "2026-12-10");
	await run3.commit();

	const run4 = await Registry.open({ executor, today: "2026-12-18" });
	assert.equal(run4.events.get(old.id).mergedInto, latest.id, "merge is saved");
	const { events } = await compilePublicEvents({ registry: run4, compiledImageDir: dir, downloadThumbnail: async () => true });
	const titles = events.map((event) => event.title).sort();
	assert.deepEqual(titles, [
		"Monopoly Festive Experience",
		"Sacred Caves: Dunhuang, Buddhism, And The Silk Road",
		"Sesame Street Magical Art World",
	]);
});

test("dated events are carried forward until their end date, however long since last seen", async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "carry-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const executor = await createSqliteExecutor(":memory:");
	const run1 = await Registry.open({ executor, today: "2026-12-01" });
	run1.upsertEvent({ title: "Long Exhibition", daterange: ["01 Dec 2026", "01 Mar 2027"] });
	await run1.commit();
	const soon = await Registry.open({ executor, today: "2026-12-12" });
	assert.equal(soon.getCarriedForwardEvents().length, 1);
	const later = await Registry.open({ executor, today: "2027-02-20" });
	assert.equal(later.getCarriedForwardEvents().length, 1, "unseen for 81 days, still running");
	const ended = await Registry.open({ executor, today: "2027-03-02" });
	assert.equal(ended.getCarriedForwardEvents().length, 0, "dropped once the end date passes");
});

const render = (width, height) =>
	sharp({ create: { width, height, channels: 3, background: { r: width % 255, g: 40, b: height % 255 } } })
		.png()
		.toBuffer();

test("when the strict review rejects everything, one looser pass can still supply an image", async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "relaxed-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const png = await render(1200, 800);
	const calls = [];
	const images = await buildGallery(
		{ title: "Christmas Kampung at Santai" },
		[{ url: "https://example.com/poster.png", source: "https://example.com/" }],
		dir,
		async () => ({ buffer: png }),
		async ({ relaxed }) => {
			calls.push(Boolean(relaxed));
			return relaxed ? [{ id: 1, type: "poster", alt: "Event poster" }] : [];
		},
	);
	assert.deepEqual(calls, [false, true]);
	assert.equal(images.length, 1);
	assert.equal(images[0].type, "poster");
});

test("small social previews are used only when nothing full-size is left", async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "small-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	// Solid colours all share one perceptual hash, so give the pictures different content.
	const split = (width, height, flip) =>
		sharp({ create: { width, height, channels: 3, background: flip ? "#fff" : "#000" } })
			.composite([
				{
					input: { create: { width: Math.floor(width / 2), height, channels: 3, background: flip ? "#000" : "#fff" } },
					left: 0,
					top: 0,
				},
			])
			.png()
			.toBuffer();
	const files = { small: await split(400, 300, false), big: await split(1200, 700, true) };
	let kept = [];
	const seen = async (names) => {
		let count = 0;
		kept = [];
		await buildGallery(
			{ title: "Market" },
			names.map((name) => ({ url: `https://example.com/${name}.png` })),
			dir,
			async (url) => ({ buffer: files[url.split("/").pop().replace(".png", "")] }),
			async ({ savedImages }) => {
				count = savedImages.length;
				kept = savedImages.map((pic) => pic.url);
				return [];
			},
		);
		return count;
	};
	assert.equal(await seen(["small"]), 1, "a small preview beats no image");
	assert.equal(await seen(["small", "big"]), 1, "small ones are left out when a full-size one exists");
	assert.deepEqual(kept, ["https://example.com/big.png"]);
	files.copy = await split(1200, 900, false);
	assert.equal(await seen(["small", "copy"]), 1, "a full-size copy replaces its small preview");
	assert.deepEqual(kept, ["https://example.com/copy.png"]);
});

test("thin candidates trigger other articles, social posts and image search", async () => {
	const article = "https://www.sassymamasg.com/weekend-guide/";
	const post = "https://www.instagram.com/p/DgrtglEPHbD/";
	const source = parsePage({
		url: "https://thehoneycombers.com/weekend/",
		buffer: Buffer.from(`<h2>Christmas Kampung at Santai</h2><p>Makers, tarot and food.
<a href="${post}">See the post</a></p>`),
	});
	const pages = {
		[article]: `<title>Weekend guide</title><h2>Christmas Kampung at Santai</h2><figure><img src="https://cdn.example/kampung.jpg" alt="Kampung stalls"></figure><h2>Other thing</h2><img src="https://cdn.example/other.jpg">`,
		[post]: `<title>Santai on Instagram</title><meta property="og:image" content="https://scontent.cdninstagram.com/kampung.jpg">`,
	};
	let offered = [];
	await createEnricher({
		search: async () => ({
			items: [{ link: article, title: "Christmas Kampung at Santai and more this weekend", snippet: "Christmas Kampung at Santai" }],
		}),
		imageSearch: async () => [{ url: "https://img.example/search.jpg", source: "https://santai.sg/", width: 1200, height: 800 }],
		load: async (url) => (pages[url] ? parsePage({ url, buffer: Buffer.from(pages[url]) }) : null),
		gallery: async (_event, pictures) => {
			offered = pictures.map((picture) => picture.url);
			return [];
		},
	})(
		{ title: "Christmas Kampung at Santai", datetime: "20 Dec 2026", locations: [{ name: "Santai" }], source: [0] },
		null,
		[source],
	);
	assert.ok(offered.includes("https://cdn.example/kampung.jpg"), "picture under the event's heading in another article");
	assert.ok(!offered.includes("https://cdn.example/other.jpg"), "not pictures of other listings in that article");
	assert.ok(offered.includes("https://scontent.cdninstagram.com/kampung.jpg"), "the Instagram post's preview");
	assert.ok(offered.includes("https://img.example/search.jpg"), "Google image search");
});

test("a re-check that finds nothing better keeps the existing gallery", async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "recheck-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const calls = [];
	let searchedImages = 0;
	const event = { title: "Christmas Kampung at Santai", datetime: "20 Dec 2026", locations: [{ name: "Santai" }], source: [0] };
	const stored = {
		datetime: event.datetime,
		thumbnail: "old-960.webp",
		enrichment: {
			version: 1,
			images: [{ large: "old.webp", cover: "old-960.webp", type: "photo" }],
			keys: { "old.webp": "archive/old.webp", "old-960.webp": "archive/old-960.webp" },
			imagesChecked: "2026-10-01T00:00:00.000Z",
		},
	};
	await createEnricher({
		dir,
		download: async () => true,
		search: async () => ({ items: [] }),
		imageSearch: async () => {
			searchedImages += 1;
			return [];
		},
		load: async () => null,
		gallery: async (_event, pictures, _dir, _fetch, _select, options) => {
			calls.push(options);
			return [];
		},
	})(event, stored, [parsePage({ url: "https://thehoneycombers.com/weekend/", buffer: Buffer.from("<h2>Christmas Kampung at Santai</h2>") })]);
	assert.equal(searchedImages, 0, "no wider image search for an event that has images");
	assert.ok(calls.every((options) => !options?.relaxedPass), "no looser review for an event that has images");
	assert.equal(event.thumbnail, "old-960.webp");
	assert.equal(event.images.length, 1);
});

test("same-title events with unread or different places stay separate", () => {
	const venue = [{ venue_id: "v_bar" }];
	const sessions = mergeSameTitleEvents([
		{ title: "Jazz Night", datetime: "Fri, 5 Dec, 8pm", locations: venue },
		{ title: "Jazz Night", datetime: "Fri, 12 Dec, 8pm", locations: venue },
		{ title: "Jazz Night", datetime: "Fri, 5 Dec, 8pm", locations: venue, source: [2] },
	]);
	assert.equal(sessions.length, 2, "yearless dates merge only when the text matches");
	const places = mergeSameTitleEvents([
		{ title: "Christmas Market", datetime: "20 Dec 2026", locations: [{ name: "Tanjong Pagar" }] },
		{ title: "Christmas Market", datetime: "20 Dec 2026", locations: [{ name: "Joo Chiat" }] },
		{ title: "Christmas Market", datetime: "20 Dec 2026", locations: [{ name: "Joo Chiat" }] },
	]);
	assert.equal(places.length, 2, "without venue IDs the place names must match");
});

// Two dated events at one venue, saved by separate runs so the sweep sees both.
async function twoAtOneVenue(executor, a, b) {
	const run1 = await Registry.open({ executor, today: "2026-12-10" });
	const venue = run1.createVenue("National Gallery Singapore");
	const first = run1.upsertEvent({ ...a, locations: [{ venue_id: venue.id }] });
	await run1.commit();
	const run2 = await Registry.open({ executor, today: "2026-12-12" });
	const second = run2.upsertEvent({ ...b, locations: [{ venue_id: venue.id }] });
	await run2.commit();
	return { first, second };
}

test("a 'different event' verdict is remembered, an unanswered pair is asked again", async () => {
	const executor = await createSqliteExecutor(":memory:");
	await twoAtOneVenue(
		executor,
		{ ...monopoly("Christmas Light-Up at the Gallery") },
		{ ...monopoly("Christmas Craft Market at the Gallery") },
	);
	let asked = 0;
	const counting = (answer) => (prompt) => {
		asked += 1;
		return answer(prompt);
	};
	const outage = await Registry.open({ executor, today: "2026-12-14" });
	await consolidateRegistryDuplicates(outage, { llm: counting(() => Promise.reject(new Error("quota"))) });
	await outage.commit();
	const answered = await Registry.open({ executor, today: "2026-12-15" });
	assert.equal(await consolidateRegistryDuplicates(answered, { llm: counting(noMatches) }), 0);
	await answered.commit();
	assert.equal(asked, 2, "an outage is not a verdict, so the pair is asked again");
	const later = await Registry.open({ executor, today: "2026-12-17" });
	await consolidateRegistryDuplicates(later, { llm: counting(firstCandidate) });
	assert.equal(asked, 2, "the saved verdict stops the same pair being asked again");
	assert.ok([...later.events.values()].every((event) => !event.mergedInto));
});

test("the same generic title with different dates is asked about, not merged outright", async () => {
	const executor = await createSqliteExecutor(":memory:");
	await twoAtOneVenue(
		executor,
		{ title: "Guided Tour", datetime: "1 Dec 2026 – 31 Dec 2026", daterange: ["01 Dec 2026", "31 Dec 2026"] },
		{ title: "Guided Tour", datetime: "15 Dec 2026 – 15 Jan 2027", daterange: ["15 Dec 2026", "15 Jan 2027"] },
	);
	const run = await Registry.open({ executor, today: "2026-12-14" });
	let asked = 0;
	const merged = await consolidateRegistryDuplicates(run, {
		llm: (prompt) => {
			asked += 1;
			return noMatches(prompt);
		},
	});
	assert.equal(asked, 1);
	assert.equal(merged, 0);
});

test("an unmerged event stays separate and merged IDs are published as redirects", async () => {
	const executor = await createSqliteExecutor(":memory:");
	const { first, second } = await twoAtOneVenue(executor, monopoly("Monopoly Festive Experience"), monopoly("Monopoly Festive Experience!"));
	const run1 = await Registry.open({ executor, today: "2026-12-14" });
	assert.equal(await consolidateRegistryDuplicates(run1, { llm: noMatches }), 1, "same title and dates merge outright");
	assert.deepEqual(run1.exportEventRedirects(), { [first.id]: second.id });
	await run1.commit();

	const run2 = await Registry.open({ executor, today: "2026-12-15" });
	assert.equal(run2.unmergeEvent(first.id).id, second.id);
	await run2.commit();
	const run3 = await Registry.open({ executor, today: "2026-12-16" });
	assert.equal(await consolidateRegistryDuplicates(run3, { llm: firstCandidate }), 0, "never merged again");
	assert.equal(run3.events.get(first.id).mergedInto, null);
	assert.deepEqual(run3.exportEventRedirects(), {});
	assert.throws(() => run3.unmergeEvent(first.id), /not merged/);
});
