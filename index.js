import "dotenv/config";
import { openRouterUsage } from "./lib/llm-openrouter.js";
import { refreshCarried } from "./lib/enrichment/maintenance.js";
import { createEnricher } from "./lib/enrichment/index.js";

import logger, { withLogContext } from "#lib/logger.js";
import {
	FIXED_URLS_TO_SCRAPE,
	SCRAPER_OPTIONS,
	SEARCH_TERM_FOR_EVENTS,
	BLACKLISTED_DOMAINS,
	PROMPT_TEMPLATES,
	RETRY_COUNT,
	LLM_TASK_PREFERENCES,
} from "#lib/constants.js";
import { scrapeUrlForTextTags } from "#lib/crawler.js";
import {
	clearDataDirectory,
	saveAsText,
	getFilePath,
	getDirectoryPath,
} from "#lib/diskio.js";
import { generateAndParseJson } from "#lib/llm-gateway.js";
import { retryAsyncFunction } from "#lib/utils.js";
import {
	PARSED_EVENTS_RESPONSE_SCHEMA,
	UNIQUE_EVENT_TITLES_RESPONSE_SCHEMA,
	CONSOLIDATED_EVENTS_RESPONSE_SCHEMA,
	DATE_RANGES_RESPONSE_SCHEMA,
} from "#lib/schemas/index.js";
import { getSearchResultsUrls } from "#lib/google-search.js";
import { locateVenuesForEvents, locateRegistryVenues } from "#lib/locate-venues.js";
import { downloadObject } from "#lib/upload-r2.js";
import { publishCompiledArtifacts } from "#lib/publish-artifacts.js";
import { createExecutorFromEnv } from "#lib/registry/executors.js";
import { Registry, toIsoDate } from "#lib/registry/store.js";
import { resolveVenuesForEvents } from "#lib/registry/resolve-venues.js";
import {
	consolidateRegistryDuplicates,
	matchEventsToRegistry,
	mergeSameTitleEvents,
	reusableDateRange,
} from "#lib/registry/resolve-events.js";
import { checkCarriedEvents, removeNonEvents } from "#lib/event-eligibility.js";
import { compilePublicEvents } from "#lib/registry/compile-events.js";

const COMPILED_IMAGE_DIR = getDirectoryPath("compiled");
const UNIQUE_EVENT_BATCH_SIZE = 30;
// DATE_RANGES runs on paid Luna first (no meaningful RPM cap), so several events can be
// in flight at once. Keep modest: its last fallback is the free 3.5 Flash-Lite pool (15 RPM).
const DATE_RANGES_CONCURRENCY = 5;

// Runs `worker` over `items` with at most `limit` in flight; preserves no ordering guarantees
// for side effects but resolves once every item has finished.
async function mapWithConcurrency(items, limit, worker) {
	let nextIndex = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (nextIndex < items.length) {
			const item = items[nextIndex++];
			await worker(item);
		}
	});
	await Promise.all(runners);
}

function chunkArray(array, size) {
	if (!Array.isArray(array) || size <= 0) {
		return [];
	}

	const chunks = [];
	for (let index = 0; index < array.length; index += size) {
		chunks.push(array.slice(index, index + size));
	}

	return chunks;
}

// Opens the venue/event registry (Cloudflare D1, or a local SQLite file when D1 is not
// configured). Returns null on failure: the run then continues in legacy mode, without
// stable IDs, rather than inventing IDs that would not be persisted.
async function openRegistry() {
	try {
		const { executor, durable } = await createExecutorFromEnv();
		const registry = await Registry.open({ executor, durable });
		logger.info("Registry opened", {
			backend: executor.describe(),
			venues: registry.venues.size,
			recentEvents: registry.events.size,
		});
		if (!durable && process.env.NODE_ENV === "production") {
			logger.warn(
				"Registry is using a local SQLite file: venue/event IDs will not survive this machine. Set D1_DATABASE_ID and D1_API_TOKEN."
			);
		}
		return registry;
	} catch (error) {
		logger.error("Unable to open registry; continuing without stable IDs", {
			errorMessage: error?.message,
		});
		return null;
	}
}

function formatUniqueEventsForPrompt(events = []) {
	return events
		.map(({ title }) => `- ${title}`)
		.join("\n");
}

function formatMonthYear(date) {
	return `${date.toLocaleString("en-US", { month: "short" })} ${date.getFullYear()}`;
}

function generateSearchTerms(baseTerm) {
	const normalizedBase = baseTerm.trim();
	const today = new Date();
	const nextMonthDate = new Date(today.getFullYear(), today.getMonth() + 1, 1);

	return [
		`${normalizedBase} this weekend`,
		`${normalizedBase} in ${formatMonthYear(today)}`,
		`${normalizedBase} in ${formatMonthYear(nextMonthDate)}`,
	];
}

export async function main() {
	await clearDataDirectory();
	logger.summary("Run started");
	logger.info("Stage: Data directory cleared");

	let registry = await openRegistry();
	if (registry) {
		// Retire identities that earlier runs saved twice, before matching uses them.
		try {
			logger.info("Stage: Merging duplicate registry events");
			await consolidateRegistryDuplicates(registry);
		} catch (error) {
			logger.warn("Registry duplicate sweep failed; continuing", { errorMessage: error?.message });
		}
	}
	// Consolidated event object -> registry record of the same event from an earlier run.
	let eventMatches = new Map();

	let eventsData_combinedJsonString = "";
	const eventsData = {};

	const shouldPerformWebSearch = Boolean(SCRAPER_OPTIONS?.PERFORM_WEB_SEARCH);
	const fixedUrls = Array.isArray(FIXED_URLS_TO_SCRAPE)
		? FIXED_URLS_TO_SCRAPE
		: [];
	let searchTerms = [];
	let searchResultUrls = [];

	if (shouldPerformWebSearch) {
		const NUMBER_OF_SEARCH_PAGE_RESULTS = 2;
		logger.info("Stage: Generating search terms");
		searchTerms = generateSearchTerms(SEARCH_TERM_FOR_EVENTS);
		logger.info("Search terms in use", { searchTerms });

		logger.info("Stage: Fetching search results");
		const urlsBySearchTerm = await Promise.all(
			searchTerms.map(async (searchTerm) => {
				const urls = await retryAsyncFunction(
					getSearchResultsUrls,
					RETRY_COUNT,
					searchTerm,
					NUMBER_OF_SEARCH_PAGE_RESULTS
				);
				logger.info(`Fetched ${urls.length} urls`, { searchTerm });
				return urls;
			})
		);

		searchResultUrls = [...new Set(urlsBySearchTerm.flat())];
		logger.info("Stage: Search results collected", {
			totalUniqueUrls: searchResultUrls.length,
			searchTermCount: searchTerms.length,
		});
	} else {
		logger.info("Stage: Web search disabled; skipping Google search results");
	}

	const urlsToScrape = [...new Set([...fixedUrls, ...searchResultUrls])].filter(
		(url) =>
			!BLACKLISTED_DOMAINS.some((blacklistedUrl) =>
				url.includes(blacklistedUrl)
			)
	);
	logger.info("Stage: Preparing URL list", {
		fixedUrlCount: fixedUrls.length,
		searchResultUrlCount: searchResultUrls.length,
	});
	logger.info(`Total unique urls to scrape: ${urlsToScrape.length}`);

	logger.info("Stage: Scraping sources started");
	const sources = [];
	const sourcePages = [];
	let scrapeFailures = 0;
	for (let index = 0; index < urlsToScrape.length; index++) {
		const url = urlsToScrape[index];
		await withLogContext({ stage: "SCRAPE", sourceUrl: url, sourceIndex: index }, async () => {
		try {
			logger.info(
				`[${index + 1}/${urlsToScrape.length}] Getting text from ${url}`,
				{
					order: "puppeteer (2 tries) -> direct-fetch -> proxy-fetch",
					outerRetries: RETRY_COUNT,
				}
			);
			const { title = null, data = null, refs = [] } = await retryAsyncFunction(
				scrapeUrlForTextTags,
				RETRY_COUNT,
				url
			);
			if (!data) {
				throw new Error(
					`Scrape returned no text (title: ${JSON.stringify(title)}); skipping LLM extraction`
				);
			}

			const sourceIndex = sources.length;
			sources.push({ title, url });
			sourcePages.push({ title, url, refs });
			saveAsText(data, getFilePath("tmp", `raw_${index}`, "txt"));

			logger.info(`Extracting events data as JSON for ${url}`);
			const {
				rawJson: eventsJsonStr,
				parsedJson: parsedEventsPayload,
			} = await retryAsyncFunction(
				generateAndParseJson,
				RETRY_COUNT,
				PROMPT_TEMPLATES.PARSE_EVENTS_AS_JSON.replace("{content}", data), // TODO: move to system message
				{
					responseSchema: {
						name: "ParsedEvents",
						schema: PARSED_EVENTS_RESPONSE_SCHEMA,
					},
					preferenceOrder:
						LLM_TASK_PREFERENCES.PARSE_EVENTS.ORDERED,
				}
			);

			saveAsText(eventsJsonStr, getFilePath("tmp", `json_${index}`, "txt"));

			let minifiedEventsJsonStr = eventsJsonStr;
			try {
				const parsedEventsJson = JSON.parse(eventsJsonStr);
				minifiedEventsJsonStr = JSON.stringify(parsedEventsJson);
			} catch (error) {
				logger.warn("Unable to minify parsed events JSON; using original output", {
					errorMessage: error?.message,
					sourceIndex: index,
				});
			}

			const parsedEvents = Array.isArray(parsedEventsPayload?.events)
				? parsedEventsPayload.events
				: [];

			eventsData[url] = parsedEvents;
			eventsData_combinedJsonString += `Source: ${sourceIndex}\n${minifiedEventsJsonStr}\n===\n`;
		} catch (error) {
			scrapeFailures += 1;
			logger.error(`[${index + 1}/${urlsToScrape.length}] Skipping source ${url}: ${error?.message}`, {
				error,
			});
		}
		});
	}
	logger.info("Stage: Scraping sources completed", {
		successfulSources: sources.length,
		failedSources: scrapeFailures,
	});
	logger.summary("Stage: Scraping sources completed", {
		successfulSources: sources.length,
		failedSources: scrapeFailures,
	});
	saveAsText(
		JSON.stringify(sources),
		getFilePath("compiled", `sources`, "json")
	);

	const dedupeCandidates = Object.values(eventsData)
		.flat()
		.map((item) => {
			const title = typeof item?.title === "string" ? item.title.trim() : "";
			if (!title) {
				return null;
			}
			const hasDescription = typeof item?.description === "string";
			const description = hasDescription ? item.description.trim() : "";
			return {
				title,
				description: description.length > 0 ? description : null,
			};
		})
		.filter(Boolean);

	let uniqueEventSummaries = [];
	let uniqueEventSummaries_jsonString = "";

	if (dedupeCandidates.length === 0) {
		logger.warn(
			"No event candidates extracted; skipping unique event generation stage"
		);
		uniqueEventSummaries_jsonString = JSON.stringify({ uniqueEvents: [] });
	} else {
		logger.info("Stage: Generating unique event summaries");
		const {
			rawJson,
			parsedJson: uniqueEventsSummary,
		} = await retryAsyncFunction(
			async (...args) => {
				const result = await generateAndParseJson(...args);
				const uniqueEvents = result?.parsedJson?.uniqueEvents;
				const hasValidShape = Array.isArray(uniqueEvents)
					? uniqueEvents.every((event) =>
						event &&
						typeof event.title === "string" &&
						(typeof event.description === "string" || event.description === null)
					)
					: false;
				if (!hasValidShape) {
					logger.warn("Unique events payload invalid", {
						parsedJsonType: typeof result?.parsedJson,
						rawJsonPreview: result?.rawJson?.slice(0, 200),
					});
					throw new Error("LLM returned an invalid unique events array");
				}
				return result;
			},
			RETRY_COUNT,
			JSON.stringify(dedupeCandidates),
			{
				systemMessage: PROMPT_TEMPLATES.GET_UNIQUE_EVENTS_SYSTEM_MESSAGE,
				responseSchema: {
					name: "UniqueEvents",
					schema: UNIQUE_EVENT_TITLES_RESPONSE_SCHEMA,
				},
				preferenceOrder:
					LLM_TASK_PREFERENCES.UNIQUE_EVENTS.ORDERED,
				// temperature: 0,
			}
		);

		uniqueEventSummaries_jsonString = rawJson;
		uniqueEventSummaries = Array.isArray(uniqueEventsSummary?.uniqueEvents)
			? uniqueEventsSummary.uniqueEvents
			: [];

		logger.info(
			`A total of ${uniqueEventSummaries.length} unique events found.`,
			{
				uniqueEventSummaries,
			}
		);
	}
	saveAsText(
		uniqueEventSummaries_jsonString,
		getFilePath("tmp", `unique_events`, "json")
	);

	let uniqueEventsData = [];
	let uniqueEventsData_jsonString = "";

	if (uniqueEventSummaries.length === 0) {
		logger.warn("No unique event summaries available; skipping consolidation stage");
		uniqueEventsData_jsonString = JSON.stringify({ events: [] });
	} else {
		logger.info("Stage: Collating data for each unique event");
		// Structured output is always on, and free-tier Gemini has no Google Search
		// grounding, so the former Gemini google_search tool path was removed.
		const consolidationPreferences = LLM_TASK_PREFERENCES.CONSOLIDATE_EVENTS;
		const uniqueEventsBatches = chunkArray(
			uniqueEventSummaries,
			UNIQUE_EVENT_BATCH_SIZE
		);
		const batchRawResponses = [];
		const consolidatedEvents = [];

		for (let batchIndex = 0; batchIndex < uniqueEventsBatches.length; batchIndex++) {
			const batchSummaries = uniqueEventsBatches[batchIndex];
			logger.info(
				`Stage: Collating data for unique event batch ${batchIndex + 1}/${uniqueEventsBatches.length}`,
				{ batchSize: batchSummaries.length }
			);

			const {
				rawJson,
				parsedJson: uniqueEventsPayload,
			} = await retryAsyncFunction(
				generateAndParseJson,
				RETRY_COUNT,
				eventsData_combinedJsonString,
				{
					systemMessage:
						PROMPT_TEMPLATES.PREPARE_UNIQUE_EVENTS_DATA_SYSTEM_MESSAGE.replace(
							"{uniqueEvents}",
							formatUniqueEventsForPrompt(batchSummaries)
						),
					responseSchema: {
						name: "ConsolidatedEvents",
						schema: CONSOLIDATED_EVENTS_RESPONSE_SCHEMA,
					},
					preferenceOrder: consolidationPreferences.ORDERED,
				}
			);

			const batchEvents = Array.isArray(uniqueEventsPayload?.events)
				? uniqueEventsPayload.events
				: [];

			if (!batchEvents.length) {
				logger.warn("No events returned from consolidation batch", {
					batchIndex,
					batchSize: batchSummaries.length,
				});
			}

			batchRawResponses.push({
				batchIndex,
				batchSize: batchSummaries.length,
				rawJson,
			});
			consolidatedEvents.push(...batchEvents);
		}

		logger.info("Unique event consolidation batches completed", {
			totalBatches: uniqueEventsBatches.length,
			totalEvents: consolidatedEvents.length,
		});

		uniqueEventsData_jsonString = JSON.stringify(batchRawResponses);
		uniqueEventsData = consolidatedEvents;
	}

	saveAsText(
		uniqueEventsData_jsonString,
		getFilePath("tmp", `unique_events_data`, "json")
	);

	if (uniqueEventsData.length > 0) {
		// Before venue, date, link and image work, so nothing is spent on what is left out.
		logger.info("Stage: Checking that each item is something to go to");
		uniqueEventsData = await removeNonEvents(uniqueEventsData, { sources, today: toIsoDate() });
	}

	if (uniqueEventsData.length > 0 && registry) {
		// Stable identities before enrichment, so enrichment can skip work for known
		// venues (location) and known events (date range, thumbnail).
		try {
			logger.info("Stage: Resolving venues against registry");
			await resolveVenuesForEvents(uniqueEventsData, registry);
			uniqueEventsData = mergeSameTitleEvents(uniqueEventsData, registry);
			logger.info("Stage: Matching events against registry");
			eventMatches = await matchEventsToRegistry(uniqueEventsData, registry);
		} catch (error) {
			logger.error("Registry resolution failed; continuing without stable IDs", {
				errorMessage: error?.message,
				stack: error?.stack,
			});
			registry = null;
			eventMatches = new Map();
		}
	}

	if (uniqueEventsData.length > 0) {
		// The three enrichment stages below run CONCURRENTLY (Promise.allSettled at the end).
		// Each writes different fields of an event (locations / daterange / link+thumbnail)
		// and they mostly use different rate-limit pools: LOCATE_VENUES -> free 3.5 Flash-Lite
		// (15 RPM, self-paced), DATE_RANGES -> paid Luna (no meaningful RPM cap, so events run
		// in parallel), thumbnails -> web search + free 3.1 Flash-Lite (kept serial: the search
		// API and 15 RPM pool are the limits). Total time ~= the slowest stage, not the sum.
		// Only shared pool: DATE_RANGES' last fallback is free 3.5 Flash-Lite; per-minute 429s
		// there are absorbed by the Gemini client's wait-and-retry.

		// LOCATE_VENUES: one call per event (sequential, ~4s apart for the 15 RPM free tier).
		// Fills approximate_region/gps/nearest_mrt/google_maps_url on each location; on
		// failure the event is kept with those fields null.
		async function runLocateVenuesStage() {
			logger.info("Stage: Locating event venues", {
				eventCount: uniqueEventsData.length,
			});
			// With a registry only venues without stored coordinates cost an LLM call.
			const locateCalls = registry
				? await locateRegistryVenues(uniqueEventsData, registry)
				: await locateVenuesForEvents(uniqueEventsData);
			logger.info("Stage: Venue location completed", { locateCalls });
		}

		async function runDateRangesStage() {
		logger.info("Stage: Generating structured datetimes");
		async function processDateRange(datetime, retryCount = 3) {
			function formatDate(date = new Date()) {
				return `${date
					.getDate()
					.toString()
					.padStart(2, "0")} ${date.toLocaleString("default", {
						month: "short",
					})} ${date.getFullYear()}`;
			}

			function isValidDateRange(dateRange) {
				return Array.isArray(dateRange) && dateRange.length === 2;
			}

			for (let attempt = 0; attempt < retryCount; attempt++) {
				const { parsedJson: response_dateRange } = await retryAsyncFunction(
					generateAndParseJson,
					RETRY_COUNT,
					JSON.stringify([datetime]),
					{
						systemMessage:
							PROMPT_TEMPLATES.FORMAT_DATE_RANGE_SYSTEM_MESSAGE.replace(
								"{todayDate}",
								formatDate()
							),
						responseSchema: {
							name: "DateRanges",
							schema: DATE_RANGES_RESPONSE_SCHEMA,
						},
						preferenceOrder:
							LLM_TASK_PREFERENCES.DATE_RANGES.ORDERED,
					}
				);
				const dateRanges = Array.isArray(response_dateRange?.dateRanges)
					? response_dateRange.dateRanges
					: [];
				const dateRange = dateRanges[0];

				if (isValidDateRange(dateRange)) {
					return dateRange;
				}

				logger.warn(
					`Date range attempt ${attempt + 1}/${retryCount}: LLM returned no valid range for ${JSON.stringify(datetime)}${attempt + 1 < retryCount ? "; retrying" : ""}`,
					{ datetime, response: dateRanges }
				);
			}

			throw new Error(
				`Failed to generate valid daterange for datetime: ${datetime} after ${retryCount} attempts`
			);
		}

		let reusedDateRanges = 0;
		await mapWithConcurrency(uniqueEventsData, DATE_RANGES_CONCURRENCY, (item) =>
			withLogContext({ stage: "DATE_RANGES", eventTitle: item?.title ?? null }, async () => {
			const reusable = reusableDateRange(item, eventMatches.get(item));
			if (reusable) {
				item.daterange = reusable;
				reusedDateRanges += 1;
				return;
			}
			try {
				logger.info(`Processing date range for event: ${item.title}`);
				const dateRange = await processDateRange(item.datetime);
				item.daterange = dateRange;
				logger.info(`Successfully added date range for event: ${item.title}`);
			} catch (error) {
				logger.error(`Unable to generate date range for "${item.title}": ${error?.message}`, {
					datetime: item?.datetime,
					error,
				});
				item.daterange = "Error: Unable to process";
			}
		}));

		logger.info("Stage: Structured datetimes generation completed", { reusedDateRanges });
		}

		async function runThumbnailsStage() {
			const enrich = createEnricher({dir: COMPILED_IMAGE_DIR, download: downloadObject});
			for (const item of uniqueEventsData) {
				await withLogContext({stage:"THUMBNAILS", eventTitle:item.title}, async () => {
					try {
						await enrich(item, eventMatches.get(item), sourcePages);
					} catch (error) {
						logger.warn("Event enrichment failed", {errorMessage:error.message});
						item.link = eventMatches.get(item)?.link ?? null;
					}
				});
			}
		}

		const stageNames = ["LOCATE_VENUES", "DATE_RANGES", "THUMBNAILS"];
		const stageResults = await Promise.allSettled([
			runLocateVenuesStage(),
			runDateRangesStage(),
			runThumbnailsStage(),
		]);
		stageResults.forEach((result, index) => {
			if (result.status === "rejected") {
				logger.error(`Enrichment stage ${stageNames[index]} crashed: ${result.reason?.message}`, {
					error: result.reason,
				});
			}
		});
	} else {
		logger.warn("No unique event data available; skipping date range and asset enrichment stages");
	}

	if (registry) {
		logger.info("Stage: Checking events carried over from earlier runs");
		await checkCarriedEvents(registry, new Set([...eventMatches.values()].map((record) => record.id)));
	}

	const {
		events: compiledEvents,
		sources: compiledSources,
		stats: compileStats,
	} = await compilePublicEvents({
		scrapedEvents: uniqueEventsData,
		eventMatches,
		sources,
		registry,
		compiledImageDir: COMPILED_IMAGE_DIR,
	});
	logger.info("Stage: Compiled public events", compileStats);
	if (registry && compileStats.carriedForward > 0) {
		await refreshCarried({
			events: compiledEvents.slice(-compileStats.carriedForward),
			registry,
			dir: COMPILED_IMAGE_DIR,
		});
	}

	if (registry) {
		saveAsText(
			JSON.stringify(registry.exportPublicVenues()),
			getFilePath("compiled", `venues`, "json")
		);
		// Old IDs of merged duplicate events and the listing each now belongs to.
		saveAsText(
			JSON.stringify(registry.exportEventRedirects()),
			getFilePath("compiled", `event-redirects`, "json")
		);
	}

	logger.info("Stage: Writing compiled artifacts to disk");

	saveAsText(
		JSON.stringify(compiledSources),
		getFilePath("compiled", `sources`, "json")
	);

	saveAsText(
		JSON.stringify(compiledEvents),
		getFilePath("compiled", `events`, "json")
	);

	saveAsText(
		JSON.stringify(new Date().toISOString()),
		getFilePath("compiled", `generationTime`, "json")
	);

	const compiledDir = getDirectoryPath("compiled");
	try {
		await publishCompiledArtifacts(compiledDir, { registry });
	} catch (error) {
		logger.error(
			`Unable to complete registry persistence and publication: ${error?.message}. Data remains available locally.`,
			{ error }
		);
		// Keep going so the run summary is logged, but flag the run as failed.
		process.exitCode = 1;
	}

	logger.summary("Run completed", {
		openRouter: openRouterUsage(),
		uniqueEvents: uniqueEventsData.length,
		publishedEvents: compiledEvents.length,
		carriedForwardEvents: compileStats.carriedForward,
		droppedEndedEvents: compileStats.droppedEnded,
		scrapeFailures,
	});
	return true;
}
