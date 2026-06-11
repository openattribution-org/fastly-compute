# CLAUDE.md

Fastly Compute service for OA edge telemetry. Detects AI bot access to a publisher's site and reports `content_retrieved` events (`source_role: edge`) to the OA telemetry endpoint. Fastly counterpart of `openattribution-org/cloudflare-worker`.

## Stack

JavaScript (no build-time transpile beyond the Compute toolchain), `@fastly/js-compute`, `@fastly/cli`.

## Commands

- `npm install`
- `fastly compute serve` — local dev server (uses `[local_server]` in `fastly.toml`)
- `npm run build` — `js-compute-runtime ./src/index.js ./bin/main.wasm`
- `fastly compute publish` — build + deploy to a Fastly service
- `npm run typecheck` — `tsc --noEmit` over `src/` (checkJs on, `@fastly/js-compute` types)

## How it works

Single-file service (`src/index.js`). Skips static resources, fetches from the `origin` backend immediately, then classifies in the background via `event.waitUntil`:

1. **Bot Management signal** (optional) — if `oa_config.verified_bot_header` is set, trust an `AI-CRAWLER` / `AI-FETCHER` / `AI-SEARCH` header from Fastly Bot Management. Only safe when a fronting Fastly service stamps the header and unsets any client-supplied copy first; never configure it on a service clients reach directly.
2. **User-agent matching** — ~50 known AI bot UA patterns. Always available.

If classified, POSTs a `content_retrieved` event to `oa_config.telemetry_path` via the `oa_telemetry` backend, authenticated with `oa_secrets.api_key`. Telemetry failures are swallowed — never surfaced to the publisher's visitors. Bot categories: `training`, `inference`, `search`.

## Configuration

- `fastly.toml` — manifest; `[local_server]` block holds dev backends + stores
- Backends: `origin` (the site), `oa_telemetry` (`telemetry.openattribution.org`, TLS:443)
- Secret store `oa_secrets`, key `api_key` — content-owner key (`oat_pub_…`) with `telemetry:write` scope for the verified domain (the service reports about that site, so not a platform `oat_pk_…` key)
- Config store `oa_config`, keys `telemetry_path` (default `https://telemetry.openattribution.org/events`) and optional `verified_bot_header`

## Conventions

- British English
- Strict TypeScript checking of the JS (`checkJs`, `skipLibCheck: false`)
- Keep parity with `cloudflare-worker`: same event shape, same bot categories, same UA pattern list
