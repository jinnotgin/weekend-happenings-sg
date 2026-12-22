#!/usr/bin/env node
// Small admin CLI for the venue/event registry. Uses the same backend selection as the
// pipeline (D1 when D1_DATABASE_ID + D1_API_TOKEN are set, else the local SQLite file).
//
//   node scripts/registry.js stats
//   node scripts/registry.js venues [search]        list venues (optionally filtered)
//   node scripts/registry.js venue <id>             show one venue with its aliases
//   node scripts/registry.js merge <fromId> <intoId> retire a duplicate; stars on it redirect
//   node scripts/registry.js rename <id> <new name> change a venue's display name
//   node scripts/registry.js alias <id> <raw name>  teach the registry another spelling
//   node scripts/registry.js events [search]        list live events (optionally filtered)
//   node scripts/registry.js merge-event <fromId> <intoId>  retire a duplicate event
//   node scripts/registry.js unmerge-event <id>      undo a wrong merge; the pair is never merged again
//   node scripts/registry.js dedupe [--apply]       find duplicate events; --apply merges them
//   node scripts/registry.js check-events [--apply] find saved events nobody can go to; --apply hides
//                                                   them from the next feed (run or rebuild)
import "dotenv/config";
import { checkCarriedEvents } from "../lib/event-eligibility.js";
import { loadLiveFeed } from "../lib/registry/live-feed.js";
import { createExecutorFromEnv } from "../lib/registry/executors.js";
import { Registry, isEventActiveForPublication } from "../lib/registry/store.js";
import { consolidateRegistryDuplicates } from "../lib/registry/resolve-events.js";

const [command, ...args] = process.argv.slice(2);

function printVenue(venue) {
	const merged = venue.mergedInto ? `  -> merged into ${venue.mergedInto}` : "";
	const where = [venue.region, venue.nearestMrt].filter(Boolean).join(", ") || "not located";
	console.log(`${venue.id.padEnd(48)} ${venue.name}  [${where}]  last seen ${venue.lastSeen}${merged}`);
}

async function main() {
	const { executor } = await createExecutorFromEnv();
	const registry = await Registry.open({ executor });
	console.error(`Registry: ${executor.describe()}`);

	switch (command) {
		case "stats": {
			const active = registry.activeVenues();
			const activeEvents = [...registry.events.values()].filter((event) =>
				isEventActiveForPublication(event, registry.today, { seenThisRun: false })
			).length;
			console.log({
				venues: active.length,
				mergedVenues: registry.venues.size - active.length,
				unlocatedVenues: active.filter((venue) => venue.lat === null).length,
				aliases: registry.aliases.size,
				recentEvents: registry.events.size,
				activeEvents,
			});
			break;
		}
		case "venues": {
			const query = (args.join(" ") || "").toLowerCase();
			[...registry.venues.values()]
				.filter((venue) => !query || venue.name.toLowerCase().includes(query) || venue.id.includes(query))
				.sort((a, b) => a.name.localeCompare(b.name))
				.forEach(printVenue);
			break;
		}
		case "venue": {
			const venue = registry.venues.get(args[0]);
			if (!venue) throw new Error(`No venue ${args[0]}`);
			printVenue(venue);
			for (const [alias, venueId] of registry.aliases) {
				if (venueId === venue.id) console.log(`  alias: ${alias}`);
			}
			break;
		}
		case "merge": {
			const [fromId, intoId] = args;
			registry.mergeVenue(fromId, intoId);
			await registry.commit();
			console.log(`Merged ${fromId} into ${registry.canonicalVenueId(intoId)}`);
			break;
		}
		case "rename": {
			const [id, ...nameParts] = args;
			const venue = registry.venues.get(id);
			if (!venue || nameParts.length === 0) throw new Error("Usage: rename <id> <new name>");
			venue.name = nameParts.join(" ");
			registry.dirtyVenues.add(id);
			registry.addAlias(venue.name, id);
			await registry.commit();
			console.log(`Renamed ${id} to "${venue.name}"`);
			break;
		}
		case "alias": {
			const [id, ...nameParts] = args;
			if (!registry.venues.get(id) || nameParts.length === 0) {
				throw new Error("Usage: alias <id> <raw name>");
			}
			registry.addAlias(nameParts.join(" "), id);
			await registry.commit();
			console.log(`Added alias to ${id}`);
			break;
		}
		case "events": {
			const query = (args.join(" ") || "").toLowerCase();
			[...registry.events.values()]
				.filter((event) => !event.mergedInto && isEventActiveForPublication(event, registry.today))
				.filter((event) => !query || event.title.toLowerCase().includes(query) || event.id.includes(query))
				.sort((a, b) => a.title.localeCompare(b.title))
				.forEach((event) =>
					console.log(
						`${event.id.padEnd(14)} ${event.title}  [${event.dateStart ?? "?"} – ${event.dateEnd ?? "?"}]  last seen ${event.lastSeen}${event.thumbnail ? "" : "  (no image)"}`,
					),
				);
			break;
		}
		case "merge-event": {
			const [fromId, intoId] = args;
			const into = registry.mergeEvent(fromId, intoId);
			await registry.commit();
			console.log(`Merged event ${fromId} into ${into.id} (${into.title})`);
			break;
		}
		case "unmerge-event": {
			const [id] = args;
			const survivor = registry.unmergeEvent(id);
			await registry.commit();
			console.log(`Restored event ${id}; it will not be merged with ${survivor?.id ?? "its survivor"} again`);
			break;
		}
		case "dedupe": {
			// Without --apply this only reports: the sweep runs, nothing is committed.
			const apply = args.includes("--apply");
			const merged = await consolidateRegistryDuplicates(registry);
			for (const event of registry.events.values()) {
				if (event.mergedInto && registry.dirtyEvents.has(event.id))
					console.log(`${event.id} "${event.title}" -> ${event.mergedInto} "${registry.events.get(event.mergedInto)?.title}"`);
			}
			if (apply && merged > 0) await registry.commit();
			console.log(`${merged} duplicate event(s) ${apply ? "merged" : "found; run with --apply to merge"}`);
			break;
		}
		case "check-events": {
			const apply = args.includes("--apply");
			const { events } = await loadLiveFeed();
			const result = await checkCarriedEvents(registry, new Set(), { listedIds: new Set(events.map(({ id }) => id)) });
			for (const { id, title, eligibility } of result.hidden)
				console.log(`${id} "${title}" [${eligibility.kind}] ${eligibility.reason}`);
			if (apply) await registry.commit();
			console.log(`${result.checked} checked, ${result.hidden.length} ${apply ? "hidden from the next feed" : "would be hidden; run with --apply to save"}`);
			if (result.unanswered) throw new Error(`${result.unanswered} event(s) got no answer; run this again to finish them`);
			break;
		}
		default:
			console.log("Commands: stats | venues [search] | venue <id> | merge <from> <into> | rename <id> <name> | alias <id> <name> | events [search] | merge-event <from> <into> | unmerge-event <id> | dedupe [--apply] | check-events [--apply]");
	}
}

main().catch((error) => {
	console.error(error.message);
	process.exit(1);
});
