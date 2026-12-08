import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSqliteExecutor } from "../lib/registry/executors.js";
import { Registry, isEventActiveForPublication } from "../lib/registry/store.js";
import { matchEventsToRegistry } from "../lib/registry/resolve-events.js";
import { compilePublicEvents } from "../lib/registry/compile-events.js";
import { publishCompiledArtifacts } from "../lib/publish-artifacts.js";

const noRetry = (operation) => operation();
const failingLlm = () => Promise.reject(new Error("LLM unavailable"));

function seedVenue(registry, name, region = "Central") {
	const venue = registry.createVenue(name);
	registry.setVenueLocation(venue.id, {
		approximate_region: region,
		approximate_gps: { lat: 1.3, lng: 103.85 },
		approximate_nearest_mrt: "City Hall (EW13/NS25)",
		google_maps_url: `https://maps.example/${venue.id}`,
	});
	return venue;
}

test("150 -> 100 repeated + 20 new + 50 unseen active yields 170 events aligned with venues.json", async () => {
	const executor = await createSqliteExecutor(":memory:");
	try {
		const run1 = await Registry.open({ executor, today: "2026-12-01" });
		const venues = Array.from({ length: 10 }, (_, index) => seedVenue(run1, `Venue ${index + 1}`));
		const run1Sources = [{ title: "Feed 1", url: "https://example.com/feed-1" }];

		const makeEvent = (index) => ({
			title: `Active Event ${index}`,
			description: `Description ${index}`,
			datetime: "01 Dec 2026 – 31 Dec 2026",
			opening_hours: "Daily: 10am–8pm",
			daterange: ["01 Dec 2026", "31 Dec 2026"],
			category: ["Arts"],
			locations: [{ name: venues[index % venues.length].name, venue_id: venues[index % venues.length].id }],
			source: [0],
			link: `https://example.com/event-${index}`,
			thumbnail: null,
		});

		const initial150 = Array.from({ length: 150 }, (_, index) => makeEvent(index));
		const res1 = await compilePublicEvents({
			scrapedEvents: initial150,
			sources: run1Sources,
			registry: run1,
		});
		assert.equal(res1.events.length, 150);
		await run1.commit();

		// Round 2: 100 repeated, 20 brand new, 50 unseen (all still active >= 2026-12-08)
		const run2 = await Registry.open({ executor, today: "2026-12-08" });
		const run2Sources = [{ title: "Feed 2", url: "https://example.com/feed-2" }];
		const repeated100 = Array.from({ length: 100 }, (_, index) => makeEvent(index));
		const new20 = Array.from({ length: 20 }, (_, index) => makeEvent(150 + index));
		const round2Scraped = [...repeated100, ...new20];

		const matches = await matchEventsToRegistry(round2Scraped, run2, { llm: failingLlm });
		assert.equal(matches.size, 100);

		const res2 = await compilePublicEvents({
			scrapedEvents: round2Scraped,
			eventMatches: matches,
			sources: run2Sources,
			registry: run2,
		});

		assert.equal(res2.events.length, 170);
		assert.equal(res2.stats.scraped, 120);
		assert.equal(res2.stats.published, 170);
		assert.equal(res2.stats.carriedForward, 50);
		assert.equal(res2.stats.droppedEnded, 0);

		const publicVenues = run2.exportPublicVenues();
		const venueIdsInVenuesJson = new Set(publicVenues.venues.map((venue) => venue.id));
		const publishedIds = new Set(res2.events.map((event) => event.id));
		assert.equal(publishedIds.size, 170);

		for (const event of res2.events) {
			assert.ok(event.id);
			assert.ok(event.first_seen);
			assert.ok(event.last_seen);
			for (const location of event.locations) {
				if (location.venue_id) {
					assert.ok(venueIdsInVenuesJson.has(location.venue_id));
				}
			}
		}
	} finally {
		executor.close();
	}
});

test("active-date boundary rules filter ended events and skip carry-forward for undated events", async () => {
	const today = "2026-12-08";

	assert.equal(isEventActiveForPublication({ dateStart: "2026-12-01", dateEnd: "2026-12-09" }, today, { seenThisRun: false }), true);
	assert.equal(isEventActiveForPublication({ dateStart: "2026-12-01", dateEnd: "2026-12-08" }, today, { seenThisRun: false }), true);
	assert.equal(isEventActiveForPublication({ dateStart: "2026-12-01", dateEnd: "2026-12-07" }, today, { seenThisRun: false }), false);
	assert.equal(isEventActiveForPublication({ dateStart: "2026-12-01", dateEnd: "2026-12-07" }, today, { seenThisRun: true }), false);
	assert.equal(isEventActiveForPublication({ dateStart: null, dateEnd: "2026-12-10" }, today, { seenThisRun: false }), true);
	assert.equal(isEventActiveForPublication({ dateStart: "2026-12-10", dateEnd: null }, today, { seenThisRun: false }), true);
	assert.equal(isEventActiveForPublication({ dateStart: "2026-12-07", dateEnd: null }, today, { seenThisRun: false }), false);
	assert.equal(isEventActiveForPublication({ dateStart: null, dateEnd: null }, today, { seenThisRun: true }), true);
	assert.equal(isEventActiveForPublication({ dateStart: null, dateEnd: null }, today, { seenThisRun: false }), false);

	const executor = await createSqliteExecutor(":memory:");
	try {
		const run1 = await Registry.open({ executor, today: "2026-12-05" });
		const venue = seedVenue(run1, "Esplanade");
		await compilePublicEvents({
			scrapedEvents: [
				{
					title: "Ends Today",
					datetime: "01 Dec 2026 – 08 Dec 2026",
					daterange: ["01 Dec 2026", "08 Dec 2026"],
					locations: [{ name: "Esplanade", venue_id: venue.id }],
				},
				{
					title: "Already Ended",
					datetime: "01 Dec 2026 – 07 Dec 2026",
					daterange: ["01 Dec 2026", "07 Dec 2026"],
					locations: [{ name: "Esplanade", venue_id: venue.id }],
				},
				{
					title: "Open Ended Since 1970",
					datetime: "Until 15 Dec 2026",
					daterange: ["01 Jan 1970", "15 Dec 2026"],
					locations: [{ name: "Esplanade", venue_id: venue.id }],
				},
				{
					title: "Upcoming Open Start",
					datetime: "From 12 Dec 2026",
					daterange: ["12 Dec 2026", null],
					locations: [{ name: "Esplanade", venue_id: venue.id }],
				},
				{
					title: "Undated Relative Event",
					datetime: "Every weekend",
					daterange: [null, null],
					locations: [{ name: "Esplanade", venue_id: venue.id }],
				},
			],
			registry: run1,
		});
		await run1.commit();

		const run2 = await Registry.open({ executor, today });
		const res2 = await compilePublicEvents({
			scrapedEvents: [
				{
					title: "Stale Ended Scrape",
					datetime: "01 Dec 2026 – 06 Dec 2026",
					daterange: ["01 Dec 2026", "06 Dec 2026"],
					locations: [{ name: "Esplanade", venue_id: venue.id }],
				},
				{
					title: "Fresh Undated Event",
					datetime: "Ongoing",
					daterange: [null, null],
					locations: [{ name: "Esplanade", venue_id: venue.id }],
				},
			],
			registry: run2,
		});

		const titles = res2.events.map((event) => event.title);
		assert.deepEqual(titles.sort(), [
			"Ends Today",
			"Fresh Undated Event",
			"Open Ended Since 1970",
			"Upcoming Open Start",
		]);
		assert.equal(res2.stats.droppedEnded, 1);

		// Once today moves past 2026-12-12, Upcoming Open Start with null dateEnd expires if unseen.
		const run3 = await Registry.open({ executor, today: "2026-12-13" });
		const res3 = await compilePublicEvents({ scrapedEvents: [], registry: run3 });
		assert.deepEqual(res3.events.map((event) => event.title), ["Open Ended Since 1970"]);
	} finally {
		executor.close();
	}
});

test("carried-forward and fresh events align with venues.json after merge, rename, and locate", async () => {
	const executor = await createSqliteExecutor(":memory:");
	try {
		const run1 = await Registry.open({ executor, today: "2026-12-01" });
		const dup = run1.createVenue("Sands Theatre MBS");
		const surviving = run1.createVenue("Sands Theatre");
		await compilePublicEvents({
			scrapedEvents: [
				{
					title: "Carried Musical",
					datetime: "01 Dec 2026 – 31 Dec 2026",
					daterange: ["01 Dec 2026", "31 Dec 2026"],
					locations: [
						{ name: "Sands Theatre MBS", venue_id: dup.id },
						{ name: "Online", venue_id: null },
					],
				},
			],
			registry: run1,
		});
		await run1.commit();

		// Admin merges duplicate venue, renames surviving venue, and fills coordinates before next run.
		const admin = await Registry.open({ executor, today: "2026-12-05" });
		admin.mergeVenue(dup.id, surviving.id);
		const target = admin.venues.get(surviving.id);
		target.name = "Sands Theatre at Marina Bay Sands";
		admin.dirtyVenues.add(surviving.id);
		admin.setVenueLocation(surviving.id, {
			approximate_region: "Central",
			approximate_gps: { lat: 1.2834, lng: 103.8607 },
			approximate_nearest_mrt: "Bayfront (CE1/DT16)",
			google_maps_url: "https://maps.example/sands",
		});
		await admin.commit();

		const run2 = await Registry.open({ executor, today: "2026-12-08" });
		const res2 = await compilePublicEvents({
			scrapedEvents: [
				{
					title: "Fresh Musical",
					datetime: "08 Dec 2026 – 20 Dec 2026",
					daterange: ["08 Dec 2026", "20 Dec 2026"],
					locations: [{ name: "Sands Theatre MBS", venue_id: dup.id }],
				},
			],
			registry: run2,
		});

		const publicVenues = run2.exportPublicVenues();
		assert.equal(publicVenues.venues.length, 1);
		assert.equal(publicVenues.venues[0].id, surviving.id);
		assert.equal(publicVenues.redirects[dup.id], surviving.id);

		for (const event of res2.events) {
			const placed = event.locations[0];
			assert.equal(placed.venue_id, surviving.id);
			assert.equal(placed.venue_name, "Sands Theatre at Marina Bay Sands");
			assert.equal(placed.approximate_region, "Central");
			assert.deepEqual(placed.approximate_gps, { lat: 1.2834, lng: 103.8607 });
			assert.equal(placed.approximate_nearest_mrt, "Bayfront (CE1/DT16)");
			assert.equal(placed.google_maps_url, "https://maps.example/sands");
		}
		const carried = res2.events.find((event) => event.title === "Carried Musical");
		assert.equal(carried.locations[1].name, "Online");
		assert.equal(carried.locations[1].venue_id, null);
		assert.equal(carried.locations[1].approximate_gps, null);
	} finally {
		executor.close();
	}
});

test("v1 database auto-migrates and reconstructs carried-forward locations from venue_ids_json", async () => {
	const executor = await createSqliteExecutor(":memory:");
	try {
		await executor.exec(`
			CREATE TABLE venues (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				region TEXT,
				lat REAL,
				lng REAL,
				nearest_mrt TEXT,
				maps_url TEXT,
				locate_attempts INTEGER NOT NULL DEFAULT 0,
				first_seen TEXT NOT NULL,
				last_seen TEXT NOT NULL,
				merged_into TEXT REFERENCES venues(id)
			);
			CREATE TABLE venue_aliases (
				alias TEXT PRIMARY KEY,
				venue_id TEXT NOT NULL REFERENCES venues(id),
				raw_name TEXT NOT NULL,
				first_seen TEXT NOT NULL
			);
			CREATE TABLE events (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				title_key TEXT NOT NULL,
				description TEXT,
				datetime TEXT,
				date_start TEXT,
				date_end TEXT,
				daterange_json TEXT,
				category_json TEXT,
				venue_ids_json TEXT,
				link TEXT,
				thumbnail TEXT,
				thumbnail_key TEXT,
				first_seen TEXT NOT NULL,
				last_seen TEXT NOT NULL,
				seen_count INTEGER NOT NULL DEFAULT 1
			);
			CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
		`);
		await executor.batch([
			{
				sql: "INSERT INTO venues (id, name, region, lat, lng, first_seen, last_seen, merged_into) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				params: ["v_acm", "Asian Civilisations Museum", "Central", 1.287, 103.851, "2026-11-01", "2026-12-01", null],
			},
			{
				sql: "INSERT INTO venues (id, name, first_seen, last_seen, merged_into) VALUES (?, ?, ?, ?, ?)",
				params: ["v_acm_dup", "ACM Dup", "2026-11-01", "2026-11-15", "v_acm"],
			},
			{
				sql: `INSERT INTO events (id, title, title_key, description, datetime, date_start, date_end, daterange_json, category_json, venue_ids_json, link, first_seen, last_seen, seen_count)
				      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				params: [
					"e_legacy123",
					"Legacy Exhibition",
					"legacy exhibition",
					"From v1 DB",
					"01 Nov 2026 – 31 Dec 2026",
					"2026-11-01",
					"2026-12-31",
					JSON.stringify(["01 Nov 2026", "31 Dec 2026"]),
					JSON.stringify(["Arts"]),
					JSON.stringify(["v_acm_dup", "v_acm", "v_deleted"]),
					"https://example.com/legacy",
					"2026-11-14",
					"2026-12-01",
					3,
				],
			},
		]);

		const registry = await Registry.open({ executor, today: "2026-12-08" });
		const columns = (await executor.all("PRAGMA table_info('events')")).map((row) => row.name);
		assert.ok(columns.includes("opening_hours"));
		assert.ok(columns.includes("locations_json"));
		assert.ok(columns.includes("sources_json"));

		const res = await compilePublicEvents({ scrapedEvents: [], registry });
		assert.equal(res.events.length, 1);
		const carried = res.events[0];
		assert.equal(carried.id, "e_legacy123");
		assert.equal(carried.opening_hours, null);
		assert.deepEqual(carried.source, []);
		assert.equal(carried.locations.length, 1);
		assert.equal(carried.locations[0].venue_id, "v_acm");
		assert.equal(carried.locations[0].venue_name, "Asian Civilisations Museum");
		assert.equal(carried.locations[0].name, "Asian Civilisations Museum");
	} finally {
		executor.close();
	}
});

test("opening_hours persists and sources.json deduplicates and merges carried-forward sources", async () => {
	const executor = await createSqliteExecutor(":memory:");
	try {
		const run1 = await Registry.open({ executor, today: "2026-12-01" });
		const venue = seedVenue(run1, "National Museum");
		await compilePublicEvents({
			scrapedEvents: [
				{
					title: "Museum Night",
					description: "Evening program",
					datetime: "01 Dec 2026 – 31 Dec 2026",
					opening_hours: "Fri–Sat: 6pm–10pm",
					daterange: ["01 Dec 2026", "31 Dec 2026"],
					category: ["Arts"],
					locations: [{ name: "National Museum", venue_id: venue.id }],
					source: [0, 1],
				},
			],
			sources: [
				{ title: "Shared Source", url: "https://example.com/shared" },
				{ title: "Museum Feed", url: "https://example.com/museum" },
			],
			registry: run1,
		});
		await run1.commit();

		const run2 = await Registry.open({ executor, today: "2026-12-08" });
		const res2 = await compilePublicEvents({
			scrapedEvents: [
				{
					title: "Fresh Event",
					description: "Daytime program",
					datetime: "08 Dec 2026 – 10 Dec 2026",
					opening_hours: "10am–5pm",
					daterange: ["08 Dec 2026", "10 Dec 2026"],
					category: ["Family"],
					locations: [{ name: "National Museum", venue_id: venue.id }],
					source: [0],
				},
			],
			sources: [{ title: "Shared Source (Updated)", url: "https://example.com/shared" }],
			registry: run2,
		});

		assert.deepEqual(res2.sources, [
			{ title: "Shared Source (Updated)", url: "https://example.com/shared" },
			{ title: "Museum Feed", url: "https://example.com/museum" },
		]);
		const carried = res2.events.find((event) => event.title === "Museum Night");
		assert.equal(carried.opening_hours, "Fri–Sat: 6pm–10pm");
		assert.deepEqual(carried.source, [0, 1]);
	} finally {
		executor.close();
	}
});

test("carried-forward thumbnails download, advance R2 keys safely, and ended thumbnails clean up", async () => {
	const executor = await createSqliteExecutor(":memory:");
	const compiledDir = await fs.mkdtemp(path.join(os.tmpdir(), "cumulative-compiled-"));
	try {
		const run1 = await Registry.open({ executor, today: "2026-12-01" });
		const venue = seedVenue(run1, "ArtScience Museum");
		await compilePublicEvents({
			scrapedEvents: [
				{
					title: "Carried With Image",
					datetime: "01 Dec 2026 – 31 Dec 2026",
					daterange: ["01 Dec 2026", "31 Dec 2026"],
					locations: [{ name: "ArtScience Museum", venue_id: venue.id }],
					thumbnail: "carried.jpg",
				},
				{
					title: "Carried Missing Image",
					datetime: "01 Dec 2026 – 31 Dec 2026",
					daterange: ["01 Dec 2026", "31 Dec 2026"],
					locations: [{ name: "ArtScience Museum", venue_id: venue.id }],
					thumbnail: "missing.jpg",
				},
			],
			registry: run1,
			compiledImageDir: compiledDir,
		});
		await publishCompiledArtifacts(compiledDir, {
			registry: run1,
			retry: noRetry,
			upload: async () => ({
				archiveFolder: "archive-20261201-013300",
				uploadedFiles: ["events.json", "carried.jpg", "missing.jpg"],
			}),
		});

		// Round 2: scrape an ended event (to verify cleanup) and carry forward both active events.
		await fs.writeFile(path.join(compiledDir, "ended.jpg"), "ended-bytes");
		const run2 = await Registry.open({ executor, today: "2026-12-08" });
		const res2 = await compilePublicEvents({
			scrapedEvents: [
				{
					title: "Ended Scraped Event",
					datetime: "01 Dec 2026 – 05 Dec 2026",
					daterange: ["01 Dec 2026", "05 Dec 2026"],
					locations: [{ name: "ArtScience Museum", venue_id: venue.id }],
					thumbnail: "ended.jpg",
				},
			],
			registry: run2,
			compiledImageDir: compiledDir,
			downloadThumbnail: async (key, dest) => {
				if (key === "archive-20261201-013300/carried.jpg") {
					await fs.writeFile(dest, "carried-bytes");
					return true;
				}
				return false;
			},
		});

		assert.equal(res2.stats.reusedCarriedThumbnails, 1);
		assert.equal(res2.events.length, 2);
		const withImg = res2.events.find((event) => event.title === "Carried With Image");
		const withoutImg = res2.events.find((event) => event.title === "Carried Missing Image");
		assert.equal(withImg.thumbnail, "carried.jpg");
		assert.equal(withoutImg.thumbnail, null);

		await assert.rejects(fs.access(path.join(compiledDir, "ended.jpg")), { code: "ENOENT" });
		assert.equal(await fs.readFile(path.join(compiledDir, "carried.jpg"), "utf-8"), "carried-bytes");

		await publishCompiledArtifacts(compiledDir, {
			registry: run2,
			retry: noRetry,
			upload: async () => ({
				archiveFolder: "archive-20261208-013300",
				uploadedFiles: ["events.json", "carried.jpg"],
			}),
		});

		const run3 = await Registry.open({ executor, today: "2026-12-10" });
		const reloadedWithImg = run3.events.get(withImg.id);
		const reloadedWithoutImg = run3.events.get(withoutImg.id);
		assert.equal(reloadedWithImg.thumbnailKey, "archive-20261208-013300/carried.jpg");
		assert.equal(reloadedWithImg.lastSeen, "2026-12-01");
		assert.equal(reloadedWithImg.seenCount, 1);
		assert.equal(reloadedWithoutImg.thumbnailKey, "archive-20261201-013300/missing.jpg");
	} finally {
		await fs.rm(compiledDir, { recursive: true, force: true });
		executor.close();
	}
});

test("long-running event (>60 days since last_seen) loads, carries forward, and matches without duplicate", async () => {
	const executor = await createSqliteExecutor(":memory:");
	try {
		const run1 = await Registry.open({ executor, today: "2026-09-01" });
		const venue = seedVenue(run1, "National Gallery");
		const res1 = await compilePublicEvents({
			scrapedEvents: [
				{
					title: "Six Month Biennale",
					datetime: "01 Sep 2026 – 28 Feb 2027",
					daterange: ["01 Sep 2026", "28 Feb 2027"],
					locations: [{ name: "National Gallery", venue_id: venue.id }],
				},
			],
			registry: run1,
		});
		const originalId = res1.events[0].id;
		await run1.commit();

		// 98 days later (> 60 days), unseen -> still loaded & carried forward.
		const run2 = await Registry.open({ executor, today: "2026-12-08" });
		assert.ok(run2.events.has(originalId));
		const res2 = await compilePublicEvents({ scrapedEvents: [], registry: run2 });
		assert.equal(res2.events.length, 1);
		assert.equal(res2.events[0].id, originalId);

		// Re-scraped after 98 days -> matches existing record instead of creating duplicate.
		const reScraped = [
			{
				title: "Six Month Biennale",
				datetime: "01 Sep 2026 – 28 Feb 2027",
				daterange: ["01 Sep 2026", "28 Feb 2027"],
				locations: [{ name: "National Gallery", venue_id: venue.id }],
			},
		];
		const matches = await matchEventsToRegistry(reScraped, run2, { llm: failingLlm });
		assert.equal(matches.get(reScraped[0])?.id, originalId);
		const res3 = await compilePublicEvents({
			scrapedEvents: reScraped,
			eventMatches: matches,
			registry: run2,
		});
		assert.equal(res3.events.length, 1);
		assert.equal(res3.events[0].id, originalId);
		assert.equal(res3.events[0].first_seen, "2026-09-01");
		assert.equal(res3.events[0].last_seen, "2026-12-08");
	} finally {
		executor.close();
	}
});

test("same-day re-run carries forward unseen active events and excludes unseen undated events", async () => {
	const executor = await createSqliteExecutor(":memory:");
	const compiledDir = await fs.mkdtemp(path.join(os.tmpdir(), "same-day-compiled-"));
	try {
		const run1 = await Registry.open({ executor, today: "2026-12-08" });
		const venue = seedVenue(run1, "Victoria Theatre");
		await compilePublicEvents({
			scrapedEvents: [
				{
					title: "Earlier Active Event",
					datetime: "08 Dec 2026 – 20 Dec 2026",
					daterange: ["08 Dec 2026", "20 Dec 2026"],
					locations: [{ name: "Victoria Theatre", venue_id: venue.id }],
					thumbnail: "earlier.jpg",
				},
				{
					title: "Earlier Undated Event",
					datetime: "Every Sunday",
					daterange: [null, null],
					locations: [{ name: "Victoria Theatre", venue_id: venue.id }],
				},
			],
			registry: run1,
			compiledImageDir: compiledDir,
		});
		run1.setThumbnailKeys((name) => `archive-run1/${name}`, new Set(["earlier.jpg"]));
		await run1.commit();

		const run2 = await Registry.open({ executor, today: "2026-12-08" });
		let downloadCalled = 0;
		const res2 = await compilePublicEvents({
			scrapedEvents: [
				{
					title: "New Same-Day Event",
					datetime: "08 Dec 2026 – 12 Dec 2026",
					daterange: ["08 Dec 2026", "12 Dec 2026"],
					locations: [{ name: "Victoria Theatre", venue_id: venue.id }],
				},
			],
			registry: run2,
			compiledImageDir: compiledDir,
			downloadThumbnail: async (key, dest) => {
				downloadCalled += 1;
				assert.equal(key, "archive-run1/earlier.jpg");
				await fs.writeFile(dest, "img");
				return true;
			},
		});

		assert.equal(downloadCalled, 1);
		assert.deepEqual(res2.events.map((event) => event.title).sort(), [
			"Earlier Active Event",
			"New Same-Day Event",
		]);
		assert.equal(res2.events.find((event) => event.title === "Earlier Active Event").thumbnail, "earlier.jpg");
	} finally {
		await fs.rm(compiledDir, { recursive: true, force: true });
		executor.close();
	}
});

test("legacy mode without registry filters ended scraped events and cleans orphaned thumbnails", async () => {
	const compiledDir = await fs.mkdtemp(path.join(os.tmpdir(), "legacy-compiled-"));
	try {
		await fs.writeFile(path.join(compiledDir, "keep.jpg"), "keep");
		await fs.writeFile(path.join(compiledDir, "drop.jpg"), "drop");

		const res = await compilePublicEvents({
			scrapedEvents: [
				{
					title: "Active",
					daterange: ["01 Dec 2026", "20 Dec 2026"],
					thumbnail: "keep.jpg",
				},
				{
					title: "Ended",
					daterange: ["01 Dec 2026", "05 Dec 2026"],
					thumbnail: "drop.jpg",
				},
				{
					title: "Undated",
					daterange: [null, null],
					thumbnail: null,
				},
			],
			sources: [{ title: "Feed", url: "https://example.com" }],
			registry: null,
			compiledImageDir: compiledDir,
			today: "2026-12-08",
		});

		assert.deepEqual(res.events.map((event) => event.title), ["Active", "Undated"]);
		assert.equal(res.stats.droppedEnded, 1);
		assert.equal(await fs.readFile(path.join(compiledDir, "keep.jpg"), "utf-8"), "keep");
		await assert.rejects(fs.access(path.join(compiledDir, "drop.jpg")), { code: "ENOENT" });
	} finally {
		await fs.rm(compiledDir, { recursive: true, force: true });
	}
});
