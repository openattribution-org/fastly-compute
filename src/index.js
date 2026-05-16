/// <reference types="@fastly/js-compute" />
import { ConfigStore } from "fastly:config-store";
import { SecretStore } from "fastly:secret-store";
import { getGeolocationForIpAddress } from "fastly:geolocation";

// Backend declared in fastly.toml / the service config:
//   - "origin"        → the publisher's site
//   - "oa_telemetry"  → telemetry.openattribution.org
const TELEMETRY_BACKEND = "oa_telemetry";

// Static resources never carry attribution signal — skip them entirely.
const STATIC_EXT =
  /\.(css|js|mjs|jpg|jpeg|png|gif|svg|ico|woff2?|ttf|eot|map|webp|avif|mp4|webm|m4a|mp3|pdf|zip|wasm|txt|xml)$/i;

// Known AI bot user agents. This is the universally-available detection tier:
// it works on any Fastly service. If you also run Fastly's Bot Management
// product, set `verified_bot_header` in the `oa_config` config store to the
// request header it stamps (e.g. an AI-CRAWLER / AI-FETCHER signal) and that
// classification is trusted in preference to UA matching — see classify().
//
// Not catchable via UA: OpenAI Operator (disguises as Chrome), xAI Grok (fake
// Safari UA), DeepSeek (sometimes crawls unidentified). Google AI training
// crawls use the standard Googlebot UA and are only distinguishable via a bot
// management classification.
/** @type {Array<{ pattern: RegExp, category: "training" | "inference" | "search" }>} */
const AI_BOT_PATTERNS = [
  // Training crawlers
  { pattern: /GPTBot/i, category: "training" },
  { pattern: /ClaudeBot/i, category: "training" },
  { pattern: /CCBot/i, category: "training" },
  { pattern: /GoogleOther/i, category: "training" },
  { pattern: /Bytespider/i, category: "training" },
  { pattern: /Diffbot/i, category: "training" },
  { pattern: /Applebot-Extended/i, category: "training" },
  { pattern: /cohere-ai/i, category: "training" },
  { pattern: /FacebookBot/i, category: "training" },
  { pattern: /meta-externalagent/i, category: "training" },
  { pattern: /Amazonbot/i, category: "training" },
  { pattern: /DeepSeekBot/i, category: "training" },
  { pattern: /AI2Bot/i, category: "training" },
  { pattern: /PanguBot/i, category: "training" },
  { pattern: /ChatGLM-Spider/i, category: "training" },
  { pattern: /Timpibot/i, category: "training" },
  { pattern: /omgili/i, category: "training" },
  { pattern: /ImagesiftBot/i, category: "training" },
  { pattern: /FirecrawlAgent/i, category: "training" },

  // Inference fetchers (user-triggered, real-time)
  { pattern: /ChatGPT-User/i, category: "inference" },
  { pattern: /Claude-User/i, category: "inference" },
  { pattern: /Perplexity-User/i, category: "inference" },
  { pattern: /MistralAI-User/i, category: "inference" },
  { pattern: /Amzn-User/i, category: "inference" },
  { pattern: /meta-externalfetcher/i, category: "inference" },
  { pattern: /Google-Agent/i, category: "inference" },
  { pattern: /Gemini-Deep-Research/i, category: "inference" },
  { pattern: /Google-NotebookLM/i, category: "inference" },
  { pattern: /DuckAssistBot/i, category: "inference" },
  { pattern: /PhindBot/i, category: "inference" },

  // AI search indexers
  { pattern: /OAI-SearchBot/i, category: "search" },
  { pattern: /Claude-SearchBot/i, category: "search" },
  { pattern: /PerplexityBot/i, category: "search" },
  { pattern: /YouBot/i, category: "search" },
  { pattern: /PetalBot/i, category: "search" },
  { pattern: /Bravebot/i, category: "search" },
  { pattern: /AzureAI-SearchBot/i, category: "search" },
  { pattern: /meta-webindexer/i, category: "search" },
  { pattern: /ExaBot/i, category: "search" },
];

// Fastly Bot Management AI signals → OA bot_category, when a verified-bot
// header is configured.
/** @type {Record<string, "training" | "inference" | "search">} */
const SIGNAL_MAP = {
  "AI-CRAWLER": "training",
  "AI-FETCHER": "inference",
  "AI-SEARCH": "search",
};

/** @typedef {{ category: "training" | "inference" | "search", verified: boolean, detection: "bot_management" | "user_agent" }} Classification */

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

  // Tier 1: a bot-management classification header, if this service has one.
  const verifiedHeader = config("verified_bot_header");
  if (verifiedHeader) {
    const signal = (req.headers.get(verifiedHeader) || "").toUpperCase();
    const category = SIGNAL_MAP[signal];
    if (category) {
      return { category, verified: true, detection: "bot_management" };
    }
  }

  // Tier 2: user-agent pattern matching (works on any service).
  for (const bot of AI_BOT_PATTERNS) {
    if (bot.pattern.test(ua)) {
      return { category: bot.category, verified: false, detection: "user_agent" };
    }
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

    const payload = {
      events: [
        {
          id: crypto.randomUUID(),
          type: "content_retrieved",
          timestamp: new Date().toISOString(),
          content_url: req.url,
          source_role: "edge",
          ...(req.headers.get("Content-Telemetry-ID")
            ? { content_telemetry_id: req.headers.get("Content-Telemetry-ID") }
            : {}),
          data: {
            user_agent: req.headers.get("user-agent"),
            bot_category: match.category,
            verified: match.verified,
            detection: match.detection,
            response_status: resp.status,
            ...(contentLength ? { response_bytes: parseInt(contentLength, 10) } : {}),
            ...(cacheStatus ? { cache_status: cacheStatus.toLowerCase() } : {}),
            ...(geo && geo.as_number ? { asn: geo.as_number } : {}),
            ...(geo && geo.as_name ? { asn_org: geo.as_name } : {}),
            ...(geo && geo.country_code ? { country: geo.country_code } : {}),
            ...(event.client.tlsJA3MD5 ? { ja3: event.client.tlsJA3MD5 } : {}),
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
