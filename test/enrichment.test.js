import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { publicUrl } from "../lib/enrichment/fetch.js";
import { rank, pageData, social, relevantRefs } from "../lib/enrichment/links.js";
import { parsePage } from "../lib/enrichment/page.js";
import { createEnricher } from "../lib/enrichment/index.js";
import { buildGallery } from "../lib/enrichment/images.js";
import { Registry } from "../lib/registry/store.js";
import { createSqliteExecutor } from "../lib/registry/executors.js";
import { compilePublicEvents } from "../lib/registry/compile-events.js";

const event = {
	title: "Christmas Train Show",
	datetime: "20 Nov 2026 – 3 Jan 2027",
	daterange: ["20 Nov 2026", "03 Jan 2027"],
	locations: [{ name: "Flower Dome" }],
	source: [0],
};
const home = "https://www.gardensbythebay.com.sg/";
const url = home + "christmas-train-show-2026";
const page = (html, base = url) => parsePage({ url: base, buffer: Buffer.from(html) });
const fixture =
	page(`<title>Christmas Train Show</title><meta property="og:image" content="/hero.webp?w=1200">
<script type="application/ld+json">${JSON.stringify({
		"@graph": [
			{
				"@type": "Event",
				name: event.title,
				startDate: "2026-11-20",
				image: [{ url: "/train.jpg" }],
				offers: { url: "https://tickets.example/cts" },
				organizer: { sameAs: "https://instagram.com/producer/" },
			},
		],
	})}</script>
<h2>Christmas Train Show</h2><picture><source srcset="low.webp 320w,high.webp 1200w"></picture>
<a href="https://instagram.com/p/abc/?utm_source=share">Watch</a>
<a href="/other-attraction">Book now</a><footer><a href="https://facebook.com/publisher">Follow</a></footer>`);

test("only public HTTP resources, including redirects and relative image paths", () => {
	for (const value of [
		"http://localhost",
		"http://[::1]",
		"http://[::ffff:127.0.0.1]",
		"http://0x7f000001",
		"http://169.254.169.254/",
		"file:///tmp/a",
		"https://a:b@example.com",
		"https://example.com:8080/",
	])
		assert.equal(publicUrl(value), null);
	assert.equal(publicUrl("/a", home), home + "a");
});

test("event-specific venue page beats calendar, publisher and stale editions", () => {
	const choices = rank(
		event,
		[
			home + "calendar-of-events.html",
			"https://thesmartlocal.com/article",
			home + "christmas-train-show-2025",
			url,
		].map((url) => ({ url, title: event.title })),
	);
	assert.equal(choices[0].url, url);
	assert.equal(choices.length, 3);
	assert.equal(choices[0].kind, "official");
});

test("article links and media stay in the matching section", () => {
	const source = page(
		'<h2>Christmas Train Show</h2><a href="/train">More</a><img data-src="/gallery"><h2>Another event</h2><a href="/other">More</a>',
	);
	assert.deepEqual(
		relevantRefs(event, [source]).map((r) => r.url),
		[home + "train", home + "gallery"],
	);
});

test("extracts structured data, responsive images, event posts and organiser profiles without share links or unrelated tickets", () => {
	const data = pageData(event, fixture);
	assert.deepEqual(
		data.images.map((i) => i.url),
		[home + "train.jpg", home + "hero.webp?w=1200", home + "high.webp"],
	);
	assert.deepEqual(
		data.socials.map((i) => [i.entity, i.type]),
		[
			["organiser", "profile"],
			["event", "post"],
		],
	);
	assert.equal(data.linked.length, 1);
	assert.equal(data.socials[1].url, "https://instagram.com/p/abc/");
	assert.equal(social("https://www.facebook.com/sharer.php?u=test"), null);
	assert.equal(social("https://instagram.com.evil.example/abc"), null);
});

test("homepage campaign discovery works with zero search results and no image", async () => {
	const item = structuredClone(event);
	await createEnricher({
		search: async () => null,
		load: async (address) =>
			address === home
				? page('<a href="/christmas-train-show-2026">Christmas Train Show</a>', home)
				: fixture,
		gallery: async () => [],
	})(item, null, []);
	assert.equal(item.link, url);
	assert.equal(item.links.tickets, "https://tickets.example/cts");
	assert.equal(item.thumbnail, null);
	assert.equal(item.socials.length, 2);
});

test("image processing rejects tiny, duplicate and invalid files, respects abstention, creates responsive WebP", async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gallery-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const render = (width, height) =>
		sharp({ create: { width, height, channels: 3, background: "red" } })
			.png()
			.toBuffer();
	const input = await Promise.all([
		render(20, 20),
		render(1024, 700),
		render(1024, 700),
		Buffer.from("invalid"),
	]);
	const options = [
		event,
		input.map((_, i) => ({ url: home + i, source: url })),
		dir,
		async (u) => ({ buffer: input[+u.at(-1)] }),
	];
	assert.deepEqual(await buildGallery(...options, async () => []), []);
	const images = await buildGallery(...options, async ({ savedImages }) => {
		assert.equal(savedImages.length, 1);
		return [{ id: 1, type: "photo", alt: "Train" }];
	});
	const metadata = await sharp(path.join(dir, images[0].cover)).metadata();
	assert.deepEqual([metadata.width, metadata.height, metadata.format], [960, 540, "webp"]);
	assert.equal((await fs.readdir(dir)).length, 3);
});

test("gallery keys persist through SQLite, partial R2 failures and carry-forward without leaking internal data", async (t) => {
	const executor = await createSqliteExecutor(":memory:");
	t.after(() => executor.close());
	const open = () => Registry.open({ executor, today: "2026-12-12" });
	const registry = await open();
	const images = [{ cover: "c.webp", small: "s.webp", large: "a.webp" }, { large: "b.webp" }];
	const item = {
		...structuredClone(event),
		link: url,
		images,
		thumbnail: "c.webp",
		enrichment: { images, links: { official: url }, socials: [] },
	};
	const fresh = await compilePublicEvents({ registry, scrapedEvents: [item] });
	assert.equal(fresh.events[0].enrichment, undefined);
	registry.setThumbnailKeys((name) => "archive/" + name, new Set(["a.webp", "b.webp", "c.webp", "s.webp"]));
	await registry.commit();
	const next = await open();
	const result = await compilePublicEvents({
		registry: next,
		compiledImageDir: "/tmp",
		downloadThumbnail: async (key) => key !== "archive/b.webp",
	});
	assert.equal(result.events[0].images.length, 1);
	assert.equal(result.events[0].thumbnail, "c.webp");
	assert.equal(result.events[0].links.official, url);
	assert.ok(!JSON.stringify(result.events).includes("archive/"));
});

test("a verified campaign from a venue homepage beats a keyword-rich article", async () => {
	const item = { ...event, title: "Super Mario Christmas at VivoCity", locations: [{ name: "VivoCity" }] };
	const venue = "https://www.vivocity.com.sg/";
	const campaign = venue + "happenings/super-mario-holiday-power-up/";
	const enrich = createEnricher({
		search: async () => ({
			items: [{ link: "https://magazine.example/super-mario-christmas-at-vivocity-2026", title: item.title }],
		}),
		load: async (address) =>
			address === venue
				? page('<a href="' + campaign + '">Super Mario Holiday Power-Up</a>', venue)
				: page("<title>Super Mario Holiday Power-Up</title>", address),
		gallery: async () => [],
	});
	await enrich(item, null, []);
	assert.equal(item.link, campaign);
});

test("unknown sources and unrelated booking packages are never used as defaults", async () => {
	const item = { ...event };
	const source = page("<h2>Different event</h2><a href='/wrong'>Tickets</a>");
	await createEnricher({ search: async () => null, load: async () => source, gallery: async () => [] })(
		item,
		null,
		[source],
	);
	assert.equal(item.link, null);
	const packages = page(
		'<a href="/christmas-train-show-a">Buy tickets</a><a href="/christmas-train-show-b">Buy tickets</a>',
	);
	assert.equal(pageData(event, packages).linked.length, 0);
});

test("fresh links and complete images skip search, expired links refresh independently", async () => {
	const now = new Date().toISOString();
	const stored = {
		...event,
		link: url,
		thumbnail: "cover.webp",
		thumbnailKey: "archive/cover.webp",
		enrichment: { version: 1, links: { official: url }, linksChecked: now, imagesChecked: now, images: [] },
	};
	let searches = 0,
		galleries = 0;
	const enrich = createEnricher({
		dir: "/tmp",
		download: async () => true,
		search: async () => {
			searches++;
			return { items: [{ link: url, title: event.title }] };
		},
		load: async () => fixture,
		gallery: async () => {
			galleries++;
			return [];
		},
	});
	await enrich({ ...event }, stored, []);
	assert.equal(searches, 0);
	stored.enrichment.linksChecked = "2020-01-01";
	await enrich({ ...event }, stored, []);
	assert.equal(searches, 1);
	assert.equal(galleries, 0);
});

test("R2 uploads gallery assets before manifest and only prunes stale latest objects", async (t) => {
	const { S3Client } = await import("@aws-sdk/client-s3");
	const { uploadAndUpdateLatest } = await import("../lib/upload-r2.js");
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "publish-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	for (const name of ["a.webp", "events.json", "venues.json"])
		await fs.writeFile(path.join(dir, name), "test");
	const calls = [];
	t.mock.method(S3Client.prototype, "send", async (command) => {
		calls.push(command.input);
		if (command.input.Prefix === "latest/")
			return { Contents: [{ Key: "latest/a.webp" }, { Key: "latest/old.webp" }] };
		return {};
	});
	const result = await uploadAndUpdateLatest(dir);
	assert.ok(result.archiveFolder);
	assert.deepEqual(
		calls.map((c) => c.Key).filter((k) => k?.startsWith("latest/")),
		["latest/a.webp", "latest/venues.json", "latest/events.json"],
	);
	assert.deepEqual(calls.find((c) => c.Delete).Delete.Objects, [{ Key: "latest/old.webp" }]);
});

test("deleted pages and structured events from a previous year cannot win", async () => {
	for (const load of [
		async () => {
			throw Object.assign(Error("gone"), { status: 410 });
		},
		async () =>
			page(
				'<title>Christmas Train Show</title><script type="application/ld+json">{"@type":"Event","name":"Christmas Train Show","startDate":"2025-01-01"}</script>',
			),
	]) {
		const item = { ...event };
		const enrich = createEnricher({
			search: async () => ({ items: [{ link: url, title: event.title }] }),
			load,
			gallery: async () => [],
		});
		await enrich(item, { ...event, link: url, enrichment: { links: { official: url } } }, []);
		assert.equal(item.link, null);
	}
});

test("an unfamiliar venue's URL-encoded event page beats coverage even when a speech repeats every word", async () => {
	const item = {
		...event,
		title: "Harbour Lantern Festival",
		locations: [{ name: "Harbour Arts Centre, Hall 4" }],
	};
	const prior = "https://www.harbourartscentre.example/events/Harbour%20Lantern%20Festival";
	const speech = "https://department.example/briefing/harbour-lantern-festival";
	const news = "https://news.example/features/harbour-lantern-festival";
	const search = async () => ({
		items: [
			{ link: speech, title: "Speech by minister at Harbour Lantern Festival" },
			{ link: news, title: item.title },
		],
	});
	const load = async (address) =>
		page(
			(address === news ? '<meta property="og:type" content="article">' : "") +
				"<title>Harbour Lantern Festival</title>",
			address,
		);
	const enrich = createEnricher({ search, load, gallery: async () => [] });
	await enrich(item, { ...item, link: prior, enrichment: { links: { kind: "details" } } }, []);
	assert.equal(item.link, prior);
	assert.equal(item.links.kind, "official");
	assert.equal(rank(item, [{ url: speech, title: "Remarks at Harbour Lantern Festival" }]).length, 0);
});
test("replacement needs stronger evidence, not just title overlap", async () => {
	const { mayReplace } = await import("../lib/enrichment/evidence.js");
	const item = { title: "Wildlife Week", datetime: "May 2026" };
	const existing = { url: "https://museum.example/events/wildlife-week", kind: "details" };
	const candidate = { url: "https://organiser.example/events/wildlife-week", kind: "official" };
	assert.equal(mayReplace(item, existing, { ...candidate, article: true }), false);
	assert.equal(mayReplace(item, existing, { ...candidate, unavailable: true }), false);
	assert.equal(mayReplace(item, existing, { ...candidate, structured: true }), true);
	assert.equal(mayReplace(item, existing, { ...candidate, title: "Wildlife Week 2025" }), false);
	assert.equal(mayReplace(item, { ...existing, invalid: true }, { ...candidate, kind: "tickets" }), true);
	assert.equal(
		mayReplace(item, { ...existing, title: "Wildlife Week 2025" }, { ...candidate, kind: "details" }),
		true,
	);
});

test("a more specific same-site event or a branded microsite can improve a generic official destination", async () => {
	const { mayReplace } = await import("../lib/enrichment/evidence.js");
	const e = { title: "Harbour Lantern Festival", datetime: "2026" };
	const list = { kind: "official", url: "https://example.org/seasonal/" };
	const detail = { kind: "official", url: "https://example.org/seasonal/harbour-lantern-festival" };
	assert(mayReplace(e, list, detail));
	assert(mayReplace(e, detail, { kind: "official", url: "https://harbourlanternfestival.sg/" }));
	assert(!mayReplace(e, detail, list));
});
