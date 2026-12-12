// Read-only sample from the public feed. Writes only to a fresh temporary directory.
import "dotenv/config";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createEnricher } from "../lib/enrichment/index.js";
import { fetchAsset } from "../lib/enrichment/fetch.js";
import { parsePage } from "../lib/enrichment/page.js";

const base = "https://data.nowinsg.com/latest/";
const [events, sources] = await Promise.all(
	["events", "sources"].map(async (name) => {
		const response = await fetch(base + name + ".json", { signal: AbortSignal.timeout(15000) });
		if (!response.ok) throw Error("Missing public " + name);
		return response.json();
	}),
);
const linksOnly = process.argv.includes("--links-only");
const selected = process.argv.slice(2).filter((arg) => arg !== "--links-only");
const sample =
	linksOnly && !selected.length
		? events.filter((_, i) => i % 6 === 0).slice(0, 50)
		: selected.map((name) => events.find((e) => e.id === name || e.title === name)).filter(Boolean);
if (!sample.length) throw Error("Provide one or more published event titles or IDs");
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nowinsg-review-"));
console.log("Local review directory", dir);
const enrich = createEnricher({
	dir,
	...(linksOnly ? { gallery: async () => [], decide: async () => -1 } : {}),
});
const report = [];
for (const item of sample) {
	for (const i of item.source.slice(0, 2)) {
		if (!sources[i] || sources[i].refs) continue;
		try {
			sources[i].refs = parsePage(await fetchAsset(sources[i].url)).refs;
		} catch {
			sources[i].refs = [];
		}
	}
	const before = item.link;
	await enrich(item, null, sources);
	delete item.enrichment;
	report.push({ before, ...item });
	console.log(
		item.title,
		item.link,
		item.links?.kind,
		item.links?.tickets,
		item.images.length,
		item.socials.length,
	);
	await fs.writeFile(path.join(dir, "review.json"), JSON.stringify(report, null, 2));
}
