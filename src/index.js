/// <reference types="@fastly/js-compute" />
import { ConfigStore } from "fastly:config-store";
import { SecretStore } from "fastly:secret-store";
import { getGeolocationForIpAddress } from "fastly:geolocation";

// Backend declared in fastly.toml / the service config:
//   - "origin"        → the publisher's site
//   - "oa_telemetry"  → telemetry.openattribution.org
const TELEMETRY_BACKEND = "oa_telemetry";

// Static page resources never carry attribution signal — skip them entirely.
// Kept in parity with cloudflare-worker. Deliberately narrow: PDFs, text, XML,
// and audio are content AI bots retrieve, so they must reach classify().
const STATIC_EXT = /\.(css|js|jpg|jpeg|png|gif|svg|ico|woff2?|ttf|eot|map|webp|avif|mp4|webm)$/i;

// Known AI bot user agents. This is the universally-available detection tier:
// it works on any Fastly service. If you also run Fastly's Bot Management
// product, set `verified_bot_header` in the `oa_config` config store to the
// request header it stamps (e.g. an AI-CRAWLER / AI-FETCHER signal) and that
// classification is trusted in preference to UA matching — see classify().
//
// SECURITY: only set `verified_bot_header` when a fronting Fastly service
// stamps that header itself AND unsets any client-supplied copy first. This
// service cannot tell who set the header; if clients can reach it directly
// with `verified_bot_header` configured, anyone can send the header and be
// reported as a verified bot.
//
// Not catchable via UA: OpenAI Operator (disguises as Chrome), xAI Grok (fake
// Safari UA), DeepSeek (sometimes crawls unidentified). Google AI training
// crawls use the standard Googlebot UA and are only distinguishable via a bot
// management classification.
/** @type {Array<{ pattern: RegExp, name: string, category: "training" | "inference" | "search" }>} */
const AI_BOT_PATTERNS = [
  // Training crawlers
  { pattern: /GPTBot/i, name: "GPTBot", category: "training" },
  { pattern: /ClaudeBot/i, name: "ClaudeBot", category: "training" },
  { pattern: /CCBot/i, name: "CCBot", category: "training" },
  { pattern: /GoogleOther/i, name: "GoogleOther", category: "training" },
  { pattern: /Bytespider/i, name: "Bytespider", category: "training" },
  { pattern: /Diffbot/i, name: "Diffbot", category: "training" },
  { pattern: /Applebot-Extended/i, name: "Applebot-Extended", category: "training" },
  { pattern: /cohere-ai/i, name: "cohere-ai", category: "training" },
  { pattern: /FacebookBot/i, name: "FacebookBot", category: "training" },
  { pattern: /meta-externalagent/i, name: "meta-externalagent", category: "training" },
  { pattern: /Amazonbot/i, name: "Amazonbot", category: "training" },
  { pattern: /DeepSeekBot/i, name: "DeepSeekBot", category: "training" },
  { pattern: /AI2Bot/i, name: "AI2Bot", category: "training" },
  { pattern: /PanguBot/i, name: "PanguBot", category: "training" },
  { pattern: /ChatGLM-Spider/i, name: "ChatGLM-Spider", category: "training" },
  { pattern: /Timpibot/i, name: "Timpibot", category: "training" },
  { pattern: /omgili/i, name: "omgili", category: "training" },
  { pattern: /ImagesiftBot/i, name: "ImagesiftBot", category: "training" },
  { pattern: /FirecrawlAgent/i, name: "FirecrawlAgent", category: "training" },
  { pattern: /xAI-Bot/i, name: "xAI-Bot", category: "training" },
  { pattern: /Google-CloudVertexBot/i, name: "Google-CloudVertexBot", category: "training" },
  { pattern: /HuggingFace-Bot/i, name: "HuggingFace-Bot", category: "training" },
  { pattern: /Brightbot/i, name: "Brightbot", category: "training" },
  { pattern: /Webzio-Extended/i, name: "Webzio-Extended", category: "training" },
  { pattern: /TerraCotta/i, name: "TerraCotta", category: "training" },

  // Inference fetchers (user-triggered, real-time)
  { pattern: /ChatGPT-User/i, name: "ChatGPT-User", category: "inference" },
  { pattern: /ChatGPT-Browser/i, name: "ChatGPT-Browser", category: "inference" },
  { pattern: /Claude-User/i, name: "Claude-User", category: "inference" },
  { pattern: /Perplexity-User/i, name: "Perplexity-User", category: "inference" },
  { pattern: /MistralAI-User/i, name: "MistralAI-User", category: "inference" },
  { pattern: /Amzn-User/i, name: "Amzn-User", category: "inference" },
  { pattern: /meta-externalfetcher/i, name: "meta-externalfetcher", category: "inference" },
  { pattern: /Google-Agent/i, name: "Google-Agent", category: "inference" },
  { pattern: /GoogleAgent-Mariner/i, name: "GoogleAgent-Mariner", category: "inference" },
  { pattern: /Gemini-Deep-Research/i, name: "Gemini-Deep-Research", category: "inference" },
  { pattern: /Google-NotebookLM/i, name: "Google-NotebookLM", category: "inference" },
  { pattern: /DuckAssistBot/i, name: "DuckAssistBot", category: "inference" },
  { pattern: /PhindBot/i, name: "PhindBot", category: "inference" },
  { pattern: /Cohere-Command/i, name: "Cohere-Command", category: "inference" },
  { pattern: /Devin\/[\d.]+/i, name: "Devin", category: "inference" },

  // AI search indexers
  { pattern: /OAI-SearchBot/i, name: "OAI-SearchBot", category: "search" },
  { pattern: /Claude-SearchBot/i, name: "Claude-SearchBot", category: "search" },
  { pattern: /PerplexityBot/i, name: "PerplexityBot", category: "search" },
  { pattern: /YouBot/i, name: "YouBot", category: "search" },
  { pattern: /PetalBot/i, name: "PetalBot", category: "search" },
  { pattern: /Bravebot/i, name: "Bravebot", category: "search" },
  { pattern: /AzureAI-SearchBot/i, name: "AzureAI-SearchBot", category: "search" },
  { pattern: /meta-webindexer/i, name: "meta-webindexer", category: "search" },
  { pattern: /ExaBot/i, name: "ExaBot", category: "search" },
  { pattern: /Andibot/i, name: "Andibot", category: "search" },
];

// Fastly Bot Management AI signals → OA bot_category, when a verified-bot
// header is configured.
/** @type {Record<string, "training" | "inference" | "search">} */
const SIGNAL_MAP = {
  "AI-CRAWLER": "training",
  "AI-FETCHER": "inference",
  "AI-SEARCH": "search",
};

/** @typedef {{ name: string | null, category: "training" | "inference" | "search", verified: boolean, detection: "bot_management" | "user_agent" }} Classification */

// Geolocation can return placeholder codes that are not ISO 3166-1 alpha-2
// (e.g. "**" for reserved ranges; Cloudflare's equivalents are "T1" and "XX").
// The telemetry schema requires ^[A-Z]{2}$, so only emit a real code.
// Kept in parity with cloudflare-worker.
/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function isoCountry(value) {
  if (typeof value !== "string" || !/^[A-Z]{2}$/.test(value)) return undefined;
  if (value === "T1" || value === "XX") return undefined;
  return value;
}

// Content-Telemetry-ID correlates multi-observer events, so only forward it
// when it is a well-formed UUID; otherwise treat it as absent.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {string | null} value
 * @returns {string | undefined}
 */
function telemetryId(value) {
  return value && UUID_PATTERN.test(value) ? value : undefined;
}

addEventListener("fetch", (event) => event.respondWith(handleRequest(event)));

/**
 * @param {FetchEvent} event
 * @returns {Promise<Response>}
 */
async function handleRequest(event) {
  const req = event.request;
  const url = new URL(req.url);

  if (STATIC_EXT.test(url.pathname)) {
    return fetch(req, { backend: "origin" });
  }

  // Pass the request straight to origin — telemetry runs in the background and
  // never delays the response.
  const resp = await fetch(req, { backend: "origin" });

  const match = classify(req);
  if (match) {
    event.waitUntil(report(event, req, resp, match));
  }

  return resp;
}

/**
 * @param {Request} req
 * @returns {Classification | null}
 */
function classify(req) {
  const ua = req.headers.get("user-agent") || "";
  const uaMatch = AI_BOT_PATTERNS.find((bot) => bot.pattern.test(ua)) || null;

  // Tier 1: a bot-management classification header, if this service has one.
  // Trustworthy only when the fronting service strips the client-supplied
  // copy before stamping its own — see the SECURITY note above.
  const verifiedHeader = config("verified_bot_header");
  if (verifiedHeader) {
    const signal = (req.headers.get(verifiedHeader) || "").toUpperCase();
    const category = SIGNAL_MAP[signal];
    if (category) {
      return {
        name: uaMatch ? uaMatch.name : null,
        category,
        verified: true,
        detection: "bot_management",
      };
    }
  }

  // Tier 2: user-agent pattern matching (works on any service).
  if (uaMatch) {
    return {
      name: uaMatch.name,
      category: uaMatch.category,
      verified: false,
      detection: "user_agent",
    };
  }

  return null;
}

/**
 * @param {FetchEvent} event
 * @param {Request} req
 * @param {Response} resp
 * @param {Classification} match
 */
async function report(event, req, resp, match) {
  try {
    const endpoint = config("telemetry_path") || "https://telemetry.openattribution.org/events";
    const apiKey = await secret("api_key");
    if (!apiKey) return;

    let geo = null;
    try {
      geo = getGeolocationForIpAddress(event.client.address);
    } catch {
      // geolocation lookups can fail for some client addresses — not fatal
    }

    const cacheStatus = resp.headers.get("x-cache") || resp.headers.get("fastly-cache-status");
    const contentLength = resp.headers.get("content-length");

    const userAgent = req.headers.get("user-agent");
    const country = isoCountry(geo && geo.country_code);
    const contentTelemetryId = telemetryId(req.headers.get("Content-Telemetry-ID"));
    const payload = {
      document_type: "event_batch",
      schema_version: "0.1",
      events: [
        {
          id: crypto.randomUUID(),
          type: "content_retrieved",
          timestamp: new Date().toISOString(),
          content_url: req.url,
          source_role: "edge",
          ...(contentTelemetryId ? { content_telemetry_id: contentTelemetryId } : {}),
          data: {
            ...(userAgent ? { user_agent: userAgent } : {}),
            ...(match.name ? { bot_name: match.name } : {}),
            bot_category: match.category,
            verified: match.verified,
            detection: match.detection,
            response_status: resp.status,
            ...(contentLength ? { response_bytes: parseInt(contentLength, 10) } : {}),
            ...(cacheStatus ? { cache_status: cacheStatus.toLowerCase() } : {}),
            ...(geo && geo.as_number ? { asn: geo.as_number } : {}),
            ...(geo && geo.as_name ? { asn_org: geo.as_name } : {}),
            ...(country ? { country } : {}),
            ...(event.client.tlsJA4 ? { ja4: event.client.tlsJA4 } : {}),
          },
        },
      ],
    };

    await fetch(endpoint, {
      method: "POST",
      backend: TELEMETRY_BACKEND,
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": apiKey,
      },
      body: JSON.stringify(payload),
    });
  } catch {
    // Telemetry must never surface to the publisher's visitors.
  }
}

/** @type {ConfigStore | undefined} */
let _configStore;
/**
 * @param {string} key
 * @returns {string | null}
 */
function config(key) {
  try {
    _configStore ||= new ConfigStore("oa_config");
    return _configStore.get(key);
  } catch {
    return null;
  }
}

/** @type {SecretStore | undefined} */
let _secretStore;
/**
 * @param {string} key
 * @returns {Promise<string | null>}
 */
async function secret(key) {
  try {
    _secretStore ||= new SecretStore("oa_secrets");
    const entry = await _secretStore.get(key);
    return entry ? entry.plaintext() : null;
  } catch {
    return null;
  }
}
