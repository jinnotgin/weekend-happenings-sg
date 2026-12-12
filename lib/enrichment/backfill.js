import { mayReplace } from "./evidence.js";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { files } from "./assets.js";
import { publicUrl } from "./fetch.js";
import { rank, social } from "./links.js";
import { toIsoDate } from "../registry/store.js";

const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");
const keyOf = (item) => item.id;
const byId = (items) => new Map(items.map((item) => [item.id, item]));
const onlyMedia = (row) => [row.link, row.thumbnail, row.thumbnail_key, row.enrichment_json ?? null];
const withoutMedia = ({ link, thumbnail, thumbnail_key, enrichment_json, ...other }) => other;

// A backfill is not a new observation. Never call upsertEvent or change dates, identities or sources.
export function mergeProposal(original, proposal, override = {}) {
	assert.equal(original.id, proposal.id);
	const current =
		original.links?.kind ||
		rank(original, [{ url: original.link, title: original.title }])[0]?.kind ||
		"details";
	const proposed = proposal.links?.kind;
	const replace =
		override.link ??
		(!original.link ||
			proposed === "official" ||
			(["venue", "editorial"].includes(current) && proposed === "tickets"));
	const allowed = mayReplace(
		original,
		{ url: original.link, kind: current },
		{ url: proposal.link, kind: proposed },
	);
	const link =
		replace && (override.link === true || allowed) && publicUrl(proposal.link)
			? proposal.link
			: original.link;
	const kind = link === proposal.link && proposed ? proposed : current;
	const links = {
		...proposal.links,
		kind,
		official: kind === "official" ? link : null,
		tickets: kind === "tickets" ? link : override.tickets === false ? null : proposal.links?.tickets || null,
	};
	const socials = (proposal.socials || [])
		.map((s) => social(s.url, s.entity))
		.filter((s) => s && s.url !== link && !override.exclude?.includes(s.url));
	const images = (proposal.images || []).filter((pic) => !override.drop?.includes(pic.id));
	const use = override.images !== false && images.length && images[0].cover;
	const updated = { ...original, link, links, socials: override.socials === false ? [] : socials };
	if (use) {
		updated.images = images;
		updated.thumbnail = images[0].cover;
	}
	return updated;
}

export function guardRows(before, live, expected, allowOriginal = true) {
	const originals = byId(before);
	assert.equal(live.length, originals.size);
	for (const row of live) {
		const original = originals.get(row.id);
		assert.deepEqual(withoutMedia(row), withoutMedia(original), "Registry changed for " + row.id);
		const actual = JSON.stringify(onlyMedia(row));
		assert(
			(allowOriginal && actual === JSON.stringify(onlyMedia(original))) ||
				actual === JSON.stringify(expected.get(row.id)),
			"Media changed for " + row.id,
		);
	}
}

export async function publishBackfill({
	mode,
	run,
	db,
	client,
	Bucket,
	local,
	read,
	write,
	exists,
	get,
	pool,
	rows,
	eligible,
	day,
}) {
	const original = byId(await read("registry.json"));
	const before = eligible.map((e) => original.get(e.id));
	const etag = await read("etag.json");
	const manifest = "latest/events.json";
	const oldBody = await fs.readFile(local("events.json"));
	const archive =
		"archive-" +
		day.replaceAll("-", "") +
		"-" +
		(await fs.stat(local("snapshot.json"))).mtime
			.toLocaleTimeString("en-GB", { timeZone: "Asia/Singapore", hour12: false })
			.replaceAll(":", "");
	const put = (Key, Body, IfMatch) =>
		client.send(
			new PutObjectCommand({
				Bucket,
				Key,
				Body,
				IfMatch,
				ContentType: Key.endsWith(".webp") ? "image/webp" : "application/json",
				CacheControl: Key === manifest ? "no-cache" : "public, max-age=3600",
			}),
		);
	const head = (Key) => client.send(new HeadObjectCommand({ Bucket, Key }));
	if (mode === "review") {
		assert(!(await exists("started.json")), "This run has already entered publication");
		const overrides = (await exists("overrides.json")) ? await read("overrides.json") : {};
		const report = [],
			events = [],
			updates = [];
		for (const event of eligible) {
			const proposal = await read("results/" + event.id + ".json");
			const next = mergeProposal(event, proposal, overrides[event.id]);
			const old = original.get(event.id);
			const prior = JSON.parse(old.enrichment_json || "null");
			const changed = next.thumbnail !== event.thumbnail;
			const images = next.images || [];
			const keys = Object.fromEntries(files(images).map((name) => [name, archive + "/" + name]));
			const enrichment = {
				...proposal.enrichment,
				links: next.links,
				socials: next.socials,
				images,
				keys,
				imagesChecked: changed ? proposal.enrichment.imagesChecked : (prior?.imagesChecked ?? null),
			};
			for (const name of files(images)) {
				assert(/^[a-f0-9]{24}-(480|960|1600)\.webp$/.test(name));
				assert((await fs.stat(local("assets/" + name))).size > 0);
			}
			assert(!event.link || publicUrl(next.link));
			assert(!event.thumbnail || next.thumbnail);
			events.push(next);
			updates.push([
				event.id,
				[next.link, next.thumbnail, keys[next.thumbnail] || old.thumbnail_key, JSON.stringify(enrichment)],
			]);
			report.push({
				id: event.id,
				title: event.title,
				before: event.link,
				candidate: proposal.link,
				link: next.link,
				kind: next.links.kind,
				tickets: next.links.tickets,
				socials: next.socials.map((s) => s.url),
				images: images.length,
				cover: images[0]?.alt,
			});
		}
		assert.deepEqual(events.map(keyOf), eligible.map(keyOf));
		await write("review.json", report);
		await write("plan.json", { archive, updates, events });
		console.log({
			changedLinks: report.filter((r) => r.link !== r.before).length,
			covers: report.filter((r) => r.images).length,
			galleries: report.filter((r) => r.images > 1).length,
			photos: report.reduce((s, r) => s + r.images, 0),
			socials: report.filter((r) => r.socials.length).length,
			tickets: report.filter((r) => r.tickets).length,
		});
		return;
	}
	const plan = await read("plan.json");
	assert.equal(plan.archive, archive);
	const body = Buffer.from(JSON.stringify(plan.events));
	const expected = new Map(plan.updates);
	assert.deepEqual(plan.events.map(keyOf), eligible.map(keyOf));
	const current = await get(manifest);
	const same = current.body.equals(body);
	assert(current.etag === etag || same, "Newer feed detected. Refusing to overwrite.");
	if (mode === "verify") {
		assert(same, "Manifest does not match");
		guardRows(before, await rows(eligible), expected, false);
		console.log("Verified D1 and R2", plan.events.length, archive);
		return;
	}
	const rollback = mode === "rollback";
	assert(rollback || mode === "apply");
	if (!rollback) assert.equal(day, toIsoDate(), "Restage for current date");
	guardRows(before, await rows(eligible), expected);
	if (rollback) assert(await exists("started.json"));
	if (!rollback && !same) {
		await write("started.json", { archive });
		const names = [...new Set(plan.events.flatMap((e) => files(e.images)))];
		await pool(names, 10, async (name) => {
			const bytes = await fs.readFile(local("assets/" + name));
			for (const folder of [archive, "latest"]) {
				const key = folder + "/" + name;
				await put(key, bytes);
				const metadata = await head(key);
				assert.equal(metadata.ContentLength, bytes.length);
				assert.equal(metadata.ETag.replaceAll('"', ""), md5(bytes));
			}
		});
		console.log("Uploaded and verified", names.length, "unique variants");
		await pool(
			[...new Set(plan.events.filter((e) => !e.images?.length && e.thumbnail).map((e) => e.thumbnail))],
			8,
			async (name) => {
				const meta = await head("latest/" + name);
				assert(meta.ContentLength > 0);
			},
		);
		for (const name of ["venues", "generationTime", "sources"])
			await put(archive + "/" + name + ".json", await fs.readFile(local(name + ".json")));
		await put(archive + "/events.json", body);
		assert.equal((await head(manifest)).ETag, etag);
		guardRows(before, await rows(eligible), expected);
	}
	const columns = await db.all("PRAGMA table_info('events')");
	if (!columns.some((c) => c.name === "enrichment_json")) {
		if (rollback && !same) return;
		await db.batch([{ sql: "ALTER TABLE events ADD COLUMN enrichment_json TEXT" }]);
	}
	const desired = rollback ? new Map(before.map((row) => [row.id, onlyMedia(row)])) : expected;
	const update = async (values) => {
		await db.batch(
			before.map((row) => ({
				sql: "UPDATE events SET link=?,thumbnail=?,thumbnail_key=?,enrichment_json=? WHERE id=? AND last_seen=? AND seen_count=?",
				params: [...values.get(row.id), row.id, row.last_seen, row.seen_count],
			})),
		);
		guardRows(before, await rows(eligible), values, false);
	};
	await update(desired);
	if (rollback ? same : !same) await put(manifest, rollback ? oldBody : body, current.etag);
	assert((await get(manifest)).body.equals(rollback ? oldBody : body));
	console.log(rollback ? "Rolled back" : "Published", plan.events.length, archive);
}
