// Dry run of the "can a visitor go to this?" check on the published feed. Reads public files
// and calls the configured model; never touches the registry or the site.
//   node scripts/check-events.js [events.json] [sources.json]
//   node scripts/check-events.js --cases     judge known examples; fails if any label is wrong
import "dotenv/config";
import fs from "node:fs/promises";
import { checkEvents } from "../lib/event-eligibility.js";
import { openRouterUsage } from "../lib/llm-openrouter.js";
import { toIsoDate } from "../lib/registry/store.js";

if (process.argv[2] === "--cases") {
	const cases = JSON.parse(await fs.readFile(new URL("../test/fixtures/event-check-cases.json", import.meta.url), "utf8"));
	const answers = await checkEvents(cases, { today: "2026-12-22" });
	const wrong = cases.filter((item) => !item.expect.includes(answers.get(item)?.kind));
	for (const item of wrong) console.log(`WRONG | ${item.title} | got ${answers.get(item)?.kind} | expected ${item.expect.join(" or ")}`);
	console.log(`${cases.length - wrong.length} of ${cases.length} correct`);
	process.exit(wrong.length ? 1 : 0);
}

const FEED = "https://data.nowinsg.com/latest/";
const load = async (file, name) =>
	file ? JSON.parse(await fs.readFile(file, "utf8")) : (await fetch(FEED + name)).json();
const [events, sources] = await Promise.all([
	load(process.argv[2], "events.json"),
	load(process.argv[3], "sources.json"),
]);
const today = toIsoDate();
const verdicts = await checkEvents(events, {
	today,
	sourceUrls: (event) => [...(event.source ?? []).map((index) => sources[index]?.url), event.link],
});
const count = {};
for (const { kind } of verdicts.values()) count[kind] = (count[kind] ?? 0) + 1;
console.log(JSON.stringify({ events: events.length, answered: verdicts.size, kinds: count, usage: openRouterUsage() }));
for (const [event, { kind, reason, hidden }] of verdicts)
	if (hidden || kind === "permanent_place") console.log(`${hidden ? "LEAVE OUT" : "keep"} | ${kind} | ${event.title} | ${event.datetime} | ${reason}`);
