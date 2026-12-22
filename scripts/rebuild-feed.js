#!/usr/bin/env node
// Rebuilds the public feed from the registry without scraping, e.g. after hiding, merging or
// renaming events. Reports what would change; --apply publishes to the live site.
//   node scripts/rebuild-feed.js [--review-images] [--apply] [--force]
// --review-images  put images chosen under old rules through the current ones, and look for
//                  replacements for those rejected (uses search and model quota)
// --force          publish even when the result looks wrong (see feedProblems)
import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { createExecutorFromEnv } from "../lib/registry/executors.js";
import { loadLiveFeed } from "../lib/registry/live-feed.js";
import { feedProblems, rebuildFeed } from "../lib/registry/rebuild-feed.js";
import { Registry } from "../lib/registry/store.js";
import { publishCompiledArtifacts } from "../lib/publish-artifacts.js";
import { downloadObject } from "../lib/upload-r2.js";

const flags = new Set(process.argv.slice(2));

async function main() {
	const { executor, durable } = await createExecutorFromEnv();
	if (!durable) throw new Error("D1 is not configured: a local registry must never replace the live feed.");
	const registry = await Registry.open({ executor, durable });
	const live = await loadLiveFeed();
	const dir = path.resolve("data", "rebuild");
	await fs.rm(dir, { recursive: true, force: true });

	const result = await rebuildFeed({
		registry,
		live,
		dir,
		download: downloadObject,
		reviewImages: flags.has("--review-images"),
	});
	const list = (heading, items, line) => {
		console.log(`\n${heading}: ${items.length}`);
		for (const item of items) console.log(`  ${line(item)}`);
	};
	console.log(`Live now: ${live.events.length} events. Rebuilt: ${result.events.length}.`);
	list("Removed", result.removed, ({ id, title }) => {
		const record = registry.events.get(id);
		const why = record?.mergedInto
			? `merged into ${record.mergedInto}`
			: record?.eligibility?.hidden
				? `${record.eligibility.kind}: ${record.eligibility.reason}`
				: "ended or no longer in the registry";
		return `${title} (${why})`;
	});
	list("Added", result.added, ({ title, datetime }) => `${title} (${datetime ?? "no date"})`);
	list("Image changed", result.imageChanged, ({ title, thumbnail }) => `${title} -> ${thumbnail ?? "no image"}`);

	const problems = feedProblems(result, live);
	for (const problem of problems) console.log(`\nPROBLEM: ${problem}`);
	if (!flags.has("--apply")) return console.log("\nDry run: nothing was saved or published.");
	if (problems.length && !flags.has("--force")) throw new Error("Not published. Check the problems above, or use --force.");
	await publishCompiledArtifacts(dir, { registry });
	console.log("\nPublished to the live site.");
}

main().catch((error) => {
	console.error(error.message);
	process.exit(1);
});
