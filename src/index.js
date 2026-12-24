// BitChord / Eclipse Addon (Cloudflare Worker) for Muzo Data (data.kouzu.in).
// Streams untouched Lossless & Hi-Res FLAC (with AAC fallback) while keeping your
// MUZO_API_KEY private inside the Worker secret store.

import { pickBestMatch } from "./matcher.js";
import { createMuzoClient, MuzoApiError, parseConfiguredCdns } from "./muzo.js";
import {
  constantTimeEqual,
  FILE_LINK_LIFETIME_SEC,
  isValidVideoId,
  normalizeApiKey,
  parsePathSegments,
  redactSecret,
  signAudioLink,
  verifyAudioLink,
} from "./security.js";

export const ADDON_ID = "app.synergy.hires";
export const ADDON_NAME = "Synergy";
export const ADDON_VERSION = "1.0.0";

const PASS_AUDIO_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
  "cache-control",
];

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type, Range, If-Range",
  "access-control-expose-headers":
    "Content-Length, Content-Range, Accept-Ranges, Content-Type, Retry-After",
  "access-control-max-age": "86400",
};

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function errorResponse(err, apiKey = "") {
  if (err instanceof MuzoApiError) {
    const extra = err.retryAfterSec ? { "retry-after": String(err.retryAfterSec) } : {};
    return json({ error: redactSecret(err.message, apiKey) }, err.status, extra);
  }
  return json({ error: redactSecret(err?.message || "Internal server error", apiKey) }, 500);
}

function normalizeQualityMode(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "high" || value === "saver" || value === "low" || value === "aac" || value === "m4a") {
    return "high";
  }
  return "lossless";
}

export function buildManifest() {
  return {
    id: ADDON_ID,
    name: ADDON_NAME,
    version: ADDON_VERSION,
    description:
      "YouTube Music catalogue streamed as untouched Lossless & Hi-Res FLAC (up to 24-bit/192kHz when available) with AAC fallback via Muzo Data.",
    contentType: "music",
    types: ["track"],
    resources: ["search", "stream", "resolve"],
    allowDownloads: true,
    settings: [
      {
        key: "quality",
        type: "select",
        label: "Audio Quality",
        default: "lossless",
        options: [
          { value: "lossless", label: "Lossless / Hi-Res (FLAC)" },
          { value: "high", label: "High (AAC / M4A)" },
        ],
      },
    ],
  };
}

function scheduleBackground(ctx, promise) {
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(promise.catch(() => {}));
  } else {
    promise.catch(() => {});
  }
}

export function createWorker(options = {}) {
  const muzo = options.muzo ?? createMuzoClient(options);

  async function handleFetch(request, env = {}, ctx = null) {
    const method = request.method.toUpperCase();
    const url = new URL(request.url);
    const segments = parsePathSegments(url.pathname);
    if (!segments) {
      return json({ error: "not found" }, 404);
    }

    const addonToken = typeof env.ADDON_TOKEN === "string" ? env.ADDON_TOKEN.trim() : "";
    const apiKey = normalizeApiKey(env.MUZO_API_KEY);
    const configuredCdns = parseConfiguredCdns(env.MUZO_CDNS);

    // Public lightweight liveness endpoint (reveals no secrets, costs 0 quota).
    if (
      segments.length === 1 &&
      (segments[0] === "healthz" || segments[0] === "health") &&
      (method === "GET" || method === "HEAD")
    ) {
      return json({
        ok: true,
        service: "synergy",
        version: ADDON_VERSION,
        configured: Boolean(addonToken && apiKey),
      });
    }

    const [token, route, id] = segments;
    if (!addonToken || !token || !(await constantTimeEqual(token, addonToken))) {
      return json({ error: "not found" }, 404);
    }

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (method !== "GET" && method !== "HEAD") {
      return json({ error: "method not allowed" }, 405, { allow: "GET, HEAD, OPTIONS" });
    }

    const base = `${url.origin}/${encodeURIComponent(addonToken)}`;

    // Info endpoint at /{token} or /{token}/
    if (!route) {
      return json({
        id: ADDON_ID,
        name: ADDON_NAME,
        version: ADDON_VERSION,
        configured: Boolean(apiKey),
        manifestURL: `${base}/manifest.json`,
        endpoints: {
          manifest: `${base}/manifest.json`,
          search: `${base}/search?q={query}`,
          resolve: `${base}/resolve?title={title}&artist={artist}&durationMs={ms}`,
          stream: `${base}/stream/{videoId}`,
          usage: `${base}/usage`,
        },
      });
    }

    // Manifest
    if (route === "manifest.json" && segments.length === 2) {
      const res = json(buildManifest(), 200, { "cache-control": "public, max-age=300" });
      return method === "HEAD" ? new Response(null, { status: 200, headers: res.headers }) : res;
    }

    if (!apiKey) {
      return json({ error: "MUZO_API_KEY secret is not configured" }, 500);
    }

    // Quota / key check endpoint
    if (route === "usage" && segments.length === 2) {
      try {
        const usage = await muzo.checkUsage(apiKey);
        return json(usage);
      } catch (err) {
        return errorResponse(err, apiKey);
      }
    }

    // Search endpoint: GET /{token}/search?q=...&limit=...&title=...&artist=...&quality=...
    if (route === "search" && segments.length === 2) {
      const qualityMode = normalizeQualityMode(url.searchParams.get("quality"));
      const rawQ = (url.searchParams.get("q") ?? "").trim();
      const title = (url.searchParams.get("title") ?? "").trim();
      const artist = (url.searchParams.get("artist") ?? "").trim();
      const query = (rawQ || [title, artist].filter(Boolean).join(" ")).slice(0, 200);
      const limit = url.searchParams.get("limit") ?? "20";

      if (!query) {
        return json({ tracks: [], albums: [], artists: [], playlists: [] });
      }

      try {
        const tracks = await muzo.searchTracks({ query, limit, apiKey, qualityMode });
        if (tracks.length > 0) {
          scheduleBackground(ctx, muzo.queueCatalog(tracks.slice(0, 10).map((t) => t.id)));
        }
        return json({ tracks, albums: [], artists: [], playlists: [] });
      } catch (err) {
        return errorResponse(err, apiKey);
      }
    }

    // Resolve endpoint (Eclipse spec): GET /{token}/resolve?title=...&artist=...&durationMs=...
    if (route === "resolve" && segments.length === 2) {
      const qualityMode = normalizeQualityMode(url.searchParams.get("quality"));
      const title = (url.searchParams.get("title") ?? "").trim();
      const artist = (url.searchParams.get("artist") ?? "").trim();
      const durationMsRaw = Number(url.searchParams.get("durationMs") ?? url.searchParams.get("duration_ms"));
      const durationSecRaw = Number(url.searchParams.get("duration"));
      const durationSec =
        Number.isFinite(durationMsRaw) && durationMsRaw > 0
          ? durationMsRaw / 1000
          : Number.isFinite(durationSecRaw) && durationSecRaw > 0
            ? durationSecRaw
            : null;

      if (!title) {
        return json({ item: null });
      }

      const query = [title, artist].filter(Boolean).join(" ").slice(0, 200);
      try {
        const tracks = await muzo.searchTracks({ query, limit: 10, apiKey, qualityMode });
        const best = pickBestMatch(tracks, { title, artist, durationSec });
        return json({ item: best });
      } catch (err) {
        return errorResponse(err, apiKey);
      }
    }

    // Stream metadata endpoint: GET /{token}/stream/{id}?quality=...
    if (route === "stream" && segments.length === 3 && id) {
      if (!isValidVideoId(id)) {
        return json({ error: "invalid track id" }, 400);
      }
      const qualityMode = normalizeQualityMode(url.searchParams.get("quality"));

      try {
        const meta = await muzo.resolveStreamMeta({ id, apiKey, qualityMode, configuredCdns });
        const nowSec = Math.floor((options.nowFn ? options.nowFn() : Date.now()) / 1000);
        const expSec = nowSec + FILE_LINK_LIFETIME_SEC;
        const sig = await signAudioLink(addonToken, id, meta.format, expSec);
        const playUrl = `${base}/audio/${encodeURIComponent(id)}?fmt=${encodeURIComponent(meta.format)}&exp=${expSec}&sig=${sig}`;

        const payload = {
          url: playUrl,
          format: meta.format,
          codec: meta.codec,
          container: meta.container,
          mimeType: meta.mimeType,
          manifest: "none",
          encrypted: false,
          quality: meta.quality,
          audioQuality: meta.audioQuality,
          expiresAt: expSec,
        };
        if (meta.sampleRate) payload.sampleRate = meta.sampleRate;
        if (meta.bitDepth) payload.bitDepth = meta.bitDepth;
        if (meta.bitrate) payload.bitrate = meta.bitrate;
        return json(payload);
      } catch (err) {
        if (err instanceof MuzoApiError && err.status === 404) {
          scheduleBackground(ctx, muzo.queueCatalog([id]));
        }
        return errorResponse(err, apiKey);
      }
    }

    // Audio proxy endpoint: GET/HEAD /{token}/audio/{id}?fmt=flac|m4a[&exp=...&sig=...]
    if (route === "audio" && segments.length === 3 && id) {
      if (!isValidVideoId(id)) {
        return json({ error: "invalid track id" }, 400);
      }
      const fmt = url.searchParams.get("fmt") === "m4a" ? "m4a" : "flac";
      const rawExp = url.searchParams.get("exp");
      const rawSig = url.searchParams.get("sig");

      if (rawExp !== null || rawSig !== null) {
        const nowSec = Math.floor((options.nowFn ? options.nowFn() : Date.now()) / 1000);
        const check = await verifyAudioLink(addonToken, id, fmt, rawExp ?? "", rawSig ?? "", nowSec);
        if (!check.ok) {
          return json({ error: check.reason }, 403);
        }
      }

      try {
        const upstream = await muzo.fetchAudioUpstream({
          request,
          id,
          fmt,
          apiKey,
          configuredCdns,
        });

        const outHeaders = new Headers(CORS_HEADERS);
        for (const h of PASS_AUDIO_HEADERS) {
          const val = upstream.headers.get(h);
          if (val) outHeaders.set(h, val);
        }
        if ((upstream.ok || upstream.status === 206) && !outHeaders.has("content-type")) {
          outHeaders.set("content-type", fmt === "m4a" ? "audio/mp4" : "audio/flac");
        }
        if ((upstream.ok || upstream.status === 206) && !outHeaders.has("accept-ranges")) {
          outHeaders.set("accept-ranges", "bytes");
        }
        if (upstream.status >= 400 && upstream.status !== 416) {
          await upstream.body?.cancel?.();
          return json({ error: `Upstream audio returned HTTP ${upstream.status}` }, upstream.status);
        }
        return new Response(method === "HEAD" ? null : upstream.body, {
          status: upstream.status,
          headers: outHeaders,
        });
      } catch (err) {
        return errorResponse(err, apiKey);
      }
    }

    return json({ error: "not found" }, 404);
  }

  return { fetch: handleFetch };
}

export default createWorker();
