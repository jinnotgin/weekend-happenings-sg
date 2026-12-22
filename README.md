# weekend-happenings-sg

End-to-end pipeline for discovering Singapore events, normalising them with LLMs, enriching each event with search metadata, and publishing the results to Cloudflare R2.

## Pipeline overview

- Reset the `data/` workspace at the start of every run.
- Build a URL queue by merging fixed sources with Google Custom Search results (optional) and filtering out blacklisted domains.
- Scrape each URL with Puppeteer (with robust retries and HTTP fallbacks) and persist the raw text snapshots under `data/tmp/`.
- Extract structured event JSON, deduplicate titles, and consolidate unique events using per-task Gemini/OpenRouter model preferences and prompt templates in `lib/prompts/`. The OpenAI provider is also supported.
- Leave out items nobody can go to (surveys, notices, places not open yet). A model labels each item and `lib/event-eligibility.js` decides which labels are hidden; events carried over from earlier runs are checked once too. If the check is unavailable, events are kept. Preview it on the live feed, without changing anything, with `node scripts/check-events.js`.
- After changing the check's prompt or model, run `node scripts/check-events.js --cases` to confirm it still labels the known examples correctly (calls the model).
- Resolve venues and match events against a persistent registry to assign stable IDs. Exact aliases retain branch and address details; uncertain matches use the registry matching models.
- Enrich venue locations and generate human-friendly date ranges, reusing stored enrichment where applicable.
- Rank source and search links, inspect event pages for tickets and social accounts, and generate responsive covers and galleries.
- Compile the cumulative active `events.json` feed (fresh active events plus still-active unseen events carried forward from the registry, excluding ended events), keeping every event's venue references aligned with `venues.json`, merging carried-forward `sources.json` entries, and downloading carried-forward thumbnails from R2.
- Write the compiled payload to `data/compiled/`, then push both a `latest/` copy and a timestamped archive to the configured Cloudflare R2 bucket (old archives are pruned beyond the most recent 30 runs).
- Save structured JSON logs under `logs/runs/<runId>/` and stream progress to the console according to the configured log level.

## Requirements

- Node.js 24 (matches the scheduled workflow and supports the built-in `node:sqlite` registry and tests)
- npm (included with Node.js)
- API access:
  - Google Gemini (REST API key; multiple keys supported for quota rotation)
  - OpenRouter API
  - OpenAI API (optional; the `openai` provider is supported but not in the default preferences)
  - Google Custom Search API (key + CX/engine ID)
  - Cloudflare R2 bucket with S3-compatible credentials
  - Cloudflare D1 database and API token for stable registry storage on ephemeral runners; local development can use SQLite
  - Optional: Bing Search API (only if you reinstate the Bing helper)

## Installation

```bash
npm install
```

If you deploy to Google Cloud Run/App Engine, run `npm run gcp-build` during the build step so Puppeteer can download Chromium once.

## Environment configuration

Create a `.env` in the repository root. `dotenv/config` loads it automatically.

| Variable | Required | Notes |
| --- | --- | --- |
| `GEMINI_API_KEYS` | Yes (unless `GEMINI_API_KEY` provided) | Comma or newline separated list. You can also use `GEMINI_API_KEY` or numbered variants (`GEMINI_API_KEY_1=...`). The first key becomes primary and the rest are used when quota is exhausted. |
| `OPENAI_API_KEY` | Conditionally | Required when any task preference uses provider `openai`. |
| `OPENROUTER_API_KEY` | Conditionally | Required when any task preference uses provider `openrouter`. |
| `GOOGLE_WEB_SEARCH_API_KEY` | Yes | Google Custom Search API key. |
| `GOOGLE_WEB_SEARCH_ENGINE_ID` | Yes | The Custom Search CX/engine ID. |
| `R2_ACCOUNT_ID` | Yes | Cloudflare account ID. |
| `R2_BUCKET_NAME` | Yes | Target bucket containing `latest/` and `archive-*` folders. |
| `R2_ACCESS_KEY_ID` | Yes | S3 access key for R2. |
| `R2_SECRET_ACCESS_KEY` | Yes | S3 secret key for R2. |
| `D1_DATABASE_ID` | For a D1 registry | Database ID; use a separate development database locally. |
| `D1_API_TOKEN` | For a D1 registry | Cloudflare API token with D1 Edit permission. |
| `D1_ACCOUNT_ID` | No | D1 account ID; defaults to `R2_ACCOUNT_ID`. |
| `REGISTRY_SQLITE_PATH` | No | Local registry path when D1 configuration is incomplete; defaults to `.registry/registry.sqlite`. |
| `PERFORM_WEB_SEARCH` | No (default `true`) | Set to `false` to skip Google search discovery and rely only on `FIXED_URLS_TO_SCRAPE`. |
| `BING_SEARCH_API_KEY` | No | Only used if you swap back to the Bing helper. |
| `NODE_ENV` | No | Console logging defaults to `error` in production and `info` otherwise. |
| `LOG_CONSOLE_LEVEL` | No | Overrides console verbosity. The scheduled workflow uses `info`. |
| `LOG_RETENTION_RUNS` | No (default `10`) | Number of run log directories to retain locally. |

> ⚠️ The run starts by deleting the entire `data/` directory (`lib/diskio.js`). Do not store anything you want to keep there.

## Running the pipeline

```bash
node start.js
```

`start.js` wraps `main()` from `index.js` and logs any top-level failures via Winston. Successful runs produce:

```
data/
  tmp/
    raw_<n>.txt                # scraped text snapshots
    json_<n>.txt               # LLM parsed JSON per source
    unique_events.json
    unique_events_data.json
  compiled/
    events.json                # cumulative active consolidated payload
    venues.json                # active venues and merged-ID redirects, when registry is available
    event-redirects.json       # merged duplicate event IDs -> surviving event ID, when registry is available
    sources.json               # URLs & titles for scraped and carried-forward active events
    generationTime.json        # ISO timestamp
    <hash>-<width>.webp        # covers and gallery images, plus legacy thumbnails
.registry/
  registry.sqlite              # local fallback registry; retained across runs
logs/
  runs/
    <runId>/
      combined.log
      error.log
      summary.log
```

The `compiled/` folder is uploaded to Cloudflare R2 and mirrored to both `latest/` and an `archive-YYYYMMDD-HHMMSS/` folder. Older archives beyond the most recent 30 runs are automatically deleted.
## Event enrichment

The feed retains `link` and `thumbnail`. Optional `links` contains the primary `kind`, official, ticket, venue and editorial destinations. `socials` distinguishes event posts, profiles and organiser accounts. Each of up to five ordered `images` has a local `large` filename, dimensions, type, alt text and source page. The first normally includes 480 and 960 pixel `small` and `cover` files. Raw candidates stay in memory. Only publish images you have permission to use. Source links document origin and do not establish permission.

The static domain hints in `lib/enrichment/links.js` are curated. Unrecognised sites can still supply event details. Cached official links expire after 14 days, other destinations after three days, and images after 30 days. The registry tracks each archive key separately. Changed dates trigger a new lookup. Existing records are enriched as they reappear in scrapes.

Review without publishing or modifying the registry using `node scripts/check-enrichment.js "Event title" "another-event-id"`. It reads the public feed, uses configured search and model quotas, and writes a temporary directory with images and `review.json`. Add `--links-only` to skip image processing and model calls. With that flag and no titles, it samples up to 50 listings. The review script inspects up to two articles per listing using static HTML. The scheduled crawler also captures browser-rendered references.

## Venue and event registry

When `D1_DATABASE_ID`, `D1_API_TOKEN`, and a Cloudflare account ID are configured, the registry uses D1. Otherwise it uses the local SQLite file, outside the cleared `data/` workspace. The schema in [`db/schema.sql`](db/schema.sql) is applied automatically, including idempotent column migrations on existing databases.

Use D1 for scheduled runs: GitHub-hosted runners are ephemeral, so their local SQLite files do not carry identities into the next run. If opening the registry fails, the pipeline continues without stable IDs or `venues.json` (and without carrying forward previous runs' active events). Once the registry is open, identities must be saved before replacing the public feed; a save failure stops publication. Thumbnail archive keys are updated separately after upload, for every uploaded file (including carried-forward thumbnails so long-running events stay valid past R2's 30-archive retention).

Registry-backed events in `events.json` include `id`, `first_seen`, and `last_seen`. Events whose end date (or upcoming start date for open-ended events) is on or after the run date remain active and are carried forward automatically even if temporarily absent from a scrape, while ended events are excluded. Undated/relative events only appear in the run they were scraped. Every event's `locations` entries are hydrated live from the registry so merged venue redirects (`merged_into`) and updated venue details always align with `venues.json`; carried-forward events also retain their `opening_hours`, merge their `sources` into `sources.json`, and download their stored thumbnails from R2. The companion frontend uses venue IDs for saved venues and follows the redirects published in `venues.json` when duplicate venues are merged. Each run first merges duplicate events already in the registry (same title, venue and dates directly; similar ones after a model check). Pairs the model judges different are remembered and not asked about again. Merged event IDs are published in `event-redirects.json`; undo a wrong merge with `node scripts/registry.js unmerge-event <id>`, which also keeps that pair apart from then on.

Inspect and maintain the configured registry with:

```bash
npm run registry -- stats
npm run registry -- venues gallery
npm run registry -- venue <id>
npm run registry -- merge <duplicate-id> <surviving-id>
npm run registry -- rename <id> <new name>
npm run registry -- alias <id> <alternate name>
```

The merge, rename, and alias commands update the database. Public venue names and redirects are refreshed by the next successful pipeline publication.

## Tests and scheduled runs

```bash
npm test
```

Tests use in-memory SQLite and mocked model/R2 calls, with placeholder credentials supplied by `test/setup-env.js`.

The GitHub Actions workflow runs on Tuesdays and Thursdays at 01:33 Singapore time and also supports manual runs. See [`docs/github-actions.md`](docs/github-actions.md) for secrets, D1 setup, and operation details. Running the pipeline publishes to the configured R2 bucket.

## Customising behaviour

Most knobs live in `lib/constants.js`:

- `FIXED_URLS_TO_SCRAPE` seeds the crawler with known event feeds.
- `SCRAPER_OPTIONS.PERFORM_WEB_SEARCH` reads from `PERFORM_WEB_SEARCH` to control Google discovery.
- `SEARCH_TERM_FOR_EVENTS` is expanded into several monthly/weekend search phrases.
- `BLACKLISTED_DOMAINS` filters out noisy hosts before scraping.
- `PROMPT_TEMPLATES` load text instructions from `lib/prompts/` for parsing, deduping, consolidation, registry matching, venue location, date ranges, and image selection. Tweak these to change LLM behaviour.
- `LLM_TASK_PREFERENCES` configures provider/model fallback order per pipeline stage, including `REGISTRY_MATCHING` for venue and event identity decisions. Supported providers are `gemini`, `openrouter`, and `openai`. Entries may carry `OPTIONS: { REASONING_EFFORT }` (mapped to OpenRouter `reasoning.effort` or Gemini `thinkingLevel`). For OpenRouter, use provider-qualified model IDs (e.g. `openai/gpt-6-luna`). The dated "MODEL SELECTION RATIONALE" comment in that file explains the current choices and how to re-evaluate them.
- `EVENT_CATEGORY_GUIDANCE`, `REGION_GUIDANCE`, and MRT naming helpers are embedded into the prompts to encourage consistent metadata.

The crawler itself is implemented in `lib/crawler.js` using `puppeteer-extra` with the stealth plugin and an HTTP fallback path for JSON APIs. Update that file if you need different scraping heuristics or headers.

## Troubleshooting

- **Quota limits**: Gemini requests rotate through any keys listed in `GEMINI_API_KEYS` when the free-tier cap is reached. Review `logs/runs/<runId>/combined.log` for rotation messages.
- **Missing or changing IDs**: Check registry startup logs and the D1 configuration. SQLite identities persist only where the database file is retained between runs.
- **Search failures**: Set `PERFORM_WEB_SEARCH=false` to run with only fixed URLs, or update `GOOGLE_WEB_SEARCH_*` credentials.
- **Upload issues**: Check Cloudflare credentials and confirm the bucket exists. Failed uploads leave data in `data/compiled/` for manual inspection.
- **Puppeteer timeouts**: The crawler catches transient errors and retries with back-off; persistent issues will be logged with the offending URL for manual debugging.

## One-time enrichment of published records

Use Node 24 with the normal API, D1 and R2 credentials. The following commands share one run name and keep snapshots, checkpoints, proposals and media under the ignored `.registry/backfills/<run-name>/` directory. Use a new name for a new snapshot. Keep this directory through verification and any rollback.

```sh
node scripts/backfill-enrichment.js stage example-run --sample
node scripts/backfill-enrichment.js stage example-run
node scripts/backfill-enrichment.js review example-run
node scripts/backfill-enrichment.js apply example-run
node scripts/backfill-enrichment.js verify example-run
```

- Stage reads the live R2 feed and D1 records. It skips past end dates and preserves undated records already in the feed. Resume interrupted work with the same stage command. Add `--bulk` for six workers and paid OpenRouter vision first.
- Review writes `review.json` and `plan.json` locally. Inspect proposed links, images, sources, ticket destinations and account ownership before applying. Set per-ID controls in `overrides.json`, for example `{"e_example":{"link":false,"tickets":false,"images":false,"socials":false}}`. Rerun review after edits. Setting link to true accepts a checked candidate. You can also exclude specific social URLs with an `exclude` array or gallery image IDs with `drop`.
- Apply on the same Singapore calendar day. It uses the reviewed plan, checks for concurrent changes, uploads and checks media first and updates only media fields in D1. R2 receives the new event manifest last with an ETag precondition. The original scrape timestamp, sources and venue metadata are preserved. Keep scheduled publishing separate from the backfill.
- D1 and R2 do not share a transaction. Resume a partial apply with the same command or restore the snapshot with `node scripts/backfill-enrichment.js rollback example-run` before a newer feed is deployed. Rollback retains the additive column and uploaded assets.

Scheduled runs rotate through up to eight carried listings for maintenance without marking them newly seen. Run summaries include OpenRouter call counts and reported cost by model. Search, storage and Gemini usage are separate.
