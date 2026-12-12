import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { createExecutorFromEnv } from "../lib/registry/executors.js";
import { parseDisplayDate, toIsoDate } from "../lib/registry/store.js";
import { createEnricher } from "../lib/enrichment/index.js";
import { fetchAsset } from "../lib/enrichment/fetch.js";
import { parsePage } from "../lib/enrichment/page.js";
import { LLM_TASK_PREFERENCES } from "../lib/constants.js";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { r2Destination as client } from "../lib/upload-r2.js";
import { R2_BUCKET_NAME as Bucket } from "../config/secrets.js";

process.env.TZ = "Asia/Singapore";
const [mode, run, ...flags] = process.argv.slice(2);
assert(
	["stage", "review", "apply", "rollback", "verify"].includes(mode) && /^[a-z0-9-]{4,50}$/.test(run),
	"Usage: stage|review|apply|rollback|verify <run-name>",
);
const dir = path.resolve(".registry/backfills", run);
const { executor: db, durable } = await createExecutorFromEnv();
assert(durable, "Set D1 credentials");
const local = (name) => path.join(dir, name);
const read = async (name) => JSON.parse(await fs.readFile(local(name), "utf8"));
async function write(name, data) {
	await fs.writeFile(local(name + ".tmp"), JSON.stringify(data, null, 2));
	await fs.rename(local(name + ".tmp"), local(name));
}
const exists = (name) =>
	fs.access(local(name)).then(
		() => true,
		() => false,
	);
async function get(Key) {
	const res = await client.send(new GetObjectCommand({ Bucket, Key }));
	return { etag: res.ETag, body: Buffer.from(await res.Body.transformToByteArray()) };
}
async function pool(items, n, fn) {
	let i = 0;
	await Promise.all(
		Array.from({ length: n }, async () => {
			while (i < items.length) await fn(items[i++]);
		}),
	);
}
async function rows(events) {
	const result = [];
	for (let i = 0; i < events.length; i += 60) {
		const ids = events.slice(i, i + 60).map((e) => e.id);
		result.push(
			...(await db.all("SELECT * FROM events WHERE id IN (" + ids.map(() => "?").join(",") + ")", ids)),
		);
	}
	return result;
}
async function snapshot() {
	for (const name of ["events", "sources", "venues", "generationTime"]) {
		const { body, etag } = await get("latest/" + name + ".json");
		await fs.writeFile(local(name + ".json"), body);
		if (name === "events") await write("etag.json", etag);
	}
	const events = await read("events.json");
	const saved = await rows(events);
	assert.equal(saved.length, events.length);
	assert(
		events.every(
			(e) => /^e_[\w-]+$/.test(e.id) && saved.some((r) => r.id === e.id && r.last_seen === e.last_seen),
		),
	);
	await write("registry.json", saved);
	await write("snapshot.json", { day: toIsoDate(), count: events.length });
}
if (mode === "stage") {
	for (const name of ["assets", "results"]) await fs.mkdir(local(name), { recursive: true });
	if (!(await exists("snapshot.json"))) await snapshot();
}
const { day } = await read("snapshot.json");
const original = await read("events.json");
const eligible = original.filter(
	(e) => !parseDisplayDate(e.daterange?.[1]) || parseDisplayDate(e.daterange[1]) >= day,
);
console.log("Snapshot", day, original.length, "eligible", eligible.length);
if (mode === "stage") {
	const pending = [];
	for (const event of eligible) if (!(await exists("results/" + event.id + ".json"))) pending.push(event);
	if (flags.includes("--bulk"))
		LLM_TASK_PREFERENCES.IMAGE_SELECTION.ORDERED.sort(
			(a, b) => Number(b.PROVIDER === "openrouter") - Number(a.PROVIDER === "openrouter"),
		);
	const sources = await read("sources.json");
	const enrich = createEnricher({ dir: local("assets") });
	if (pending.length)
		await pool(sources, 4, async (source) => {
			try {
				source.refs = parsePage(await fetchAsset(source.url)).refs;
			} catch {
				source.refs = [];
			}
		});
	let count = 0;
	await pool(
		flags.includes("--sample") ? pending.slice(0, 10) : pending,
		flags.includes("--bulk") ? 6 : 1,
		async (original) => {
			const item = structuredClone(original);
			await enrich(item, null, sources);
			await write("results/" + item.id + ".json", item);
			console.log("STAGED", ++count, item.id, item.links?.kind, item.images.length, item.socials.length);
		},
	);
} else {
	const { publishBackfill } = await import("../lib/enrichment/backfill.js");
	await publishBackfill({
		mode,
		run,
		dir,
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
		original,
		eligible,
		day,
	});
}
