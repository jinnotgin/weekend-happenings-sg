import fs from "node:fs/promises";
import path from "node:path";
import { files } from "../enrichment/assets.js";
import { needsImageReview, refreshCarried } from "../enrichment/maintenance.js";
import { compilePublicEvents } from "./compile-events.js";

const MAX_REMOVED_SHARE = 0.25;

// Builds a complete feed in `dir` from the registry, without scraping. Events keep the
// order of the live feed. Nothing is saved or uploaded here.
export async function rebuildFeed({ registry, live, dir, download, reviewImages = false, refresh = refreshCarried }) {
	const listedIds = new Set(live.events.map(({ id }) => id));
	const { events, sources } = await compilePublicEvents({
		registry,
		listedIds,
		// Same base list, so pages that yielded no event stay credited.
		sources: live.sources,
		compiledImageDir: dir,
		// The saved archive copy first, then the copy the site is using now.
		downloadThumbnail: async (key, file) =>
			(await download(key, file)) || (await download(`latest/${path.basename(file)}`, file)),
	});
	const lostImages = events
		.filter((event) => !event.thumbnail && live.events.find(({ id }) => id === event.id)?.thumbnail)
		.map(({ title }) => title);

	if (reviewImages) {
		const old = events.filter(({ id }) => needsImageReview(registry.events.get(id) ?? {}));
		if (old.length) await refresh({ events: old, registry, dir, limit: old.length });
	}

	const position = new Map(live.events.map(({ id }, index) => [id, index]));
	const rank = ({ id }) => position.get(id) ?? Infinity;
	events.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));

	const used = new Set(events.flatMap((event) => [event.thumbnail, ...files(event.images)]));
	await fs.mkdir(dir, { recursive: true });
	for (const name of await fs.readdir(dir)) if (!used.has(name)) await fs.rm(path.join(dir, name));

	const output = {
		events,
		sources,
		venues: registry.exportPublicVenues(),
		"event-redirects": registry.exportEventRedirects(),
		generationTime: new Date().toISOString(),
	};
	for (const [name, value] of Object.entries(output))
		await fs.writeFile(path.join(dir, `${name}.json`), JSON.stringify(value));

	const ids = new Set(events.map(({ id }) => id));
	const before = new Map(live.events.map((event) => [event.id, event]));
	return {
		events,
		removed: live.events.filter(({ id }) => !ids.has(id)),
		added: events.filter(({ id }) => !before.has(id)),
		imageChanged: events.filter((event) => before.has(event.id) && before.get(event.id).thumbnail !== event.thumbnail),
		lostImages,
	};
}

// Reasons not to publish a rebuilt feed; empty when it looks sound.
export function feedProblems({ events, removed, lostImages }, live) {
	const problems = [];
	if (!events.length) problems.push("the new feed is empty");
	if (removed.length > live.events.length * MAX_REMOVED_SHARE)
		problems.push(`${removed.length} of ${live.events.length} live events would disappear`);
	if (lostImages.length) problems.push(`${lostImages.length} image(s) could not be downloaded: ${lostImages.join("; ")}`);
	return problems;
}
