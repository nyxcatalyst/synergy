// Muzo Data API (data.kouzu.in) client with quota-saving caches, dynamic CDN fallback,
// in-flight deduplication, and FLAC header probing.

import { describeFlacQuality, parseFlacStreamInfo, parseTotalBytesFromContentRange } from "./flac.js";
import { isValidVideoId, redactSecret, safeHttpsUrl, safeOrigin } from "./security.js";

export const DEFAULT_API_BASE = "https://data.kouzu.in/api/v1";

// Known Muzo edge CDN workers; used first so playback/probing costs 0 API credits.
// If any host rotates or returns non-2xx, the client dynamically refreshes URLs from
// GET /api/v1/stream?id=... and remembers newly discovered origins.
export const DEFAULT_CDNS = [
  "https://broken-sunset-356a.veltrix620.workers.dev",
  "https://calm-bread-1e03.muzom4andlossless.workers.dev",
  "https://odd-frog-5512.antig9469.workers.dev",
];

const SEARCH_TTL_MS = 10 * 60 * 1000;
const STREAM_TTL_MS = 15 * 60 * 1000;
const STREAM_MAX_TTL_MS = 3 * 60 * 60 * 1000;
const DURATION_TTL_MS = 60 * 60 * 1000;
const API_TIMEOUT_MS = 12_000;
const PROBE_TIMEOUT_MS = 4_500;
const DEFAULT_COOLDOWN_MS = 60_000;

export class MuzoApiError extends Error {
  constructor(message, status = 502, retryAfterSec = null) {
    super(message);
    this.name = "MuzoApiError";
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

class BoundedTtlCache {
  constructor(maxEntries = 300) {
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  get(key, now = Date.now()) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.map.delete(key);
      return undefined;
    }
    // Refresh insertion order for basic LRU eviction
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlMs, now = Date.now()) {
    if (this.map.has(key)) this.map.delete(key);
    while (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    this.map.set(key, { value, expiresAt: now + ttlMs });
  }

  delete(key) {
    this.map.delete(key);
  }
}

export function parseDurationSeconds(track) {
  if (!track || typeof track !== "object") return undefined;
  const raw = track.durationSeconds ?? track.duration;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n > 0 ? n : undefined;
    }
    if (/^\d+(?::\d{1,2}){1,2}$/.test(trimmed)) {
      const total = trimmed.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
      return Number.isFinite(total) && total > 0 ? total : undefined;
    }
  }
  return undefined;
}

export function pickLargestThumbnail(thumbnails) {
  if (!Array.isArray(thumbnails)) return undefined;
  let bestUrl = undefined;
  let bestWidth = -1;
  for (const item of thumbnails) {
    const href = safeHttpsUrl(typeof item === "string" ? item : item?.url);
    if (!href) continue;
    const width = Number(item?.width) || 0;
    if (width > bestWidth || (width === bestWidth && !bestUrl)) {
      bestWidth = width;
      bestUrl = href;
    }
  }
  return bestUrl;
}

export function mapMuzoTrack(raw, qualityMode = "lossless") {
  const id = String(raw?.videoId ?? raw?.id ?? "");
  if (!isValidVideoId(id)) return null;

  const artists = Array.isArray(raw?.artists)
    ? raw.artists
        .map((a) => (typeof a === "string" ? a : a?.name))
        .filter((s) => typeof s === "string" && s.trim())
        .map((s) => s.trim())
    : [];
  const artist =
    artists.join(", ") ||
    (typeof raw?.artist === "string" ? raw.artist.trim() : "") ||
    "Unknown Artist";
  const album =
    typeof raw?.album === "string"
      ? raw.album.trim()
      : typeof raw?.album?.name === "string"
        ? raw.album.name.trim()
        : "";
  const title = typeof raw?.title === "string" && raw.title.trim() ? raw.title.trim() : "Unknown Track";
  const duration = parseDurationSeconds(raw);
  const artworkURL = pickLargestThumbnail(raw?.thumbnails) ?? safeHttpsUrl(raw?.thumbnail) ?? undefined;
  const isHigh = qualityMode === "high";

  const out = {
    id,
    title,
    artist,
    album,
    format: isHigh ? "m4a" : "flac",
    audioQuality: isHigh ? "HIGH" : "LOSSLESS",
    infoText: isHigh ? "AAC" : "FLAC",
  };
  if (duration) out.duration = duration;
  if (artworkURL) out.artworkURL = artworkURL;
  return out;
}

export function parseConfiguredCdns(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [...DEFAULT_CDNS];
  const parsed = raw
    .split(/[,\s]+/)
    .map((entry) => safeOrigin(entry))
    .filter(Boolean);
  return parsed.length > 0 ? [...new Set(parsed)] : [...DEFAULT_CDNS];
}

function parseRetryAfterSeconds(header) {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.min(secs, 3600) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = Math.ceil((dateMs - Date.now()) / 1000);
    return delta > 0 ? Math.min(delta, 3600) : null;
  }
  return null;
}

function expiryTtlFromUrl(href, now = Date.now()) {
  try {
    const exp = Number(new URL(href).searchParams.get("exp"));
    if (Number.isFinite(exp) && exp > 1e9) {
      const ttl = exp * 1000 - now - 90_000; // 90s safety margin
      if (ttl > 30_000) return Math.min(ttl, STREAM_MAX_TTL_MS);
    }
  } catch {
    // ignore malformed URL
  }
  return STREAM_TTL_MS;
}

function collectHttpsUrls(primary, list) {
  const seen = new Set();
  const out = [];
  for (const raw of [primary, ...(Array.isArray(list) ? list : [])]) {
    const href = safeHttpsUrl(raw);
    if (href && !seen.has(href)) {
      seen.add(href);
      out.push(href);
    }
  }
  return out;
}

async function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = API_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function createMuzoClient({
  fetchImpl = (...args) => fetch(...args),
  apiBase = DEFAULT_API_BASE,
  nowFn = () => Date.now(),
} = {}) {
  const searchCache = new BoundedTtlCache(250);
  const streamMetaCache = new BoundedTtlCache(300);
  const apiUrlsCache = new BoundedTtlCache(250);
  const durationCache = new BoundedTtlCache(500);
  const inflightSearches = new Map();
  const inflightStreams = new Map();
  const queuedIds = new Set();
  let learnedCdns = [];
  let rateLimitedUntilMs = 0;

  function activeCdns(configuredCdns) {
    const merged = [...configuredCdns, ...learnedCdns];
    return [...new Set(merged)];
  }

  function rememberCdnOrigins(urls) {
    for (const href of urls) {
      const origin = safeOrigin(href);
      if (origin && !learnedCdns.includes(origin)) {
        learnedCdns.unshift(origin);
        if (learnedCdns.length > 8) learnedCdns.pop();
      }
    }
  }

  function authHeaders(apiKey, extra = {}) {
    return {
      authorization: `Bearer ${apiKey}`,
      "x-api-key": apiKey,
      ...extra,
    };
  }

  function checkRateLimitCooldown() {
    const now = nowFn();
    if (rateLimitedUntilMs > now) {
      const retryAfterSec = Math.max(1, Math.ceil((rateLimitedUntilMs - now) / 1000));
      throw new MuzoApiError(
        `Muzo rate limit cooldown active (${retryAfterSec}s remaining)`,
        429,
        retryAfterSec
      );
    }
  }

  function recordRateLimit(res) {
    const retryAfterSec = parseRetryAfterSeconds(res.headers.get("retry-after"));
    const waitMs = retryAfterSec ? retryAfterSec * 1000 : DEFAULT_COOLDOWN_MS;
    rateLimitedUntilMs = nowFn() + waitMs;
    return retryAfterSec ?? Math.ceil(DEFAULT_COOLDOWN_MS / 1000);
  }

  async function queueCatalog(ids) {
    const fresh = [];
    for (const id of ids) {
      if (isValidVideoId(id) && !queuedIds.has(id)) {
        fresh.push(id);
        queuedIds.add(id);
        if (queuedIds.size > 2000) {
          const oldest = queuedIds.values().next().value;
          queuedIds.delete(oldest);
        }
      }
      if (fresh.length >= 25) break;
    }
    if (fresh.length === 0) return false;
    try {
      const res = await fetchWithTimeout(
        fetchImpl,
        `${apiBase}/stream/add?id=${encodeURIComponent(fresh.join(","))}`,
        { headers: { accept: "application/json" } },
        5000
      );
      await res.body?.cancel?.();
      return res.ok;
    } catch {
      return false;
    }
  }

  async function searchTracks({ query, limit = 20, apiKey, qualityMode = "lossless" }) {
    const q = String(query ?? "").trim().slice(0, 200);
    if (!q) return [];
    const count = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
    const cacheKey = `${qualityMode}:${count}:${q.toLowerCase()}`;

    const cached = searchCache.get(cacheKey, nowFn());
    if (cached) return cached;

    if (inflightSearches.has(cacheKey)) return inflightSearches.get(cacheKey);

    const job = (async () => {
      checkRateLimitCooldown();
      const params = new URLSearchParams({
        q,
        filter: "songs",
        limit: String(count),
      });
      let res;
      try {
        res = await fetchWithTimeout(
          fetchImpl,
          `${apiBase}/ytm/search?${params}`,
          { headers: authHeaders(apiKey, { accept: "application/json" }) },
          API_TIMEOUT_MS
        );
      } catch (err) {
        throw new MuzoApiError(
          `Muzo search unreachable: ${redactSecret(err?.message || "network error", apiKey)}`,
          502
        );
      }

      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel?.();
        throw new MuzoApiError("Muzo API key was rejected (HTTP " + res.status + ")", res.status);
      }
      if (res.status === 429) {
        const retrySec = recordRateLimit(res);
        await res.body?.cancel?.();
        throw new MuzoApiError(
          "Muzo daily quota or rate limit reached (resets at 00:00 UTC)",
          429,
          retrySec
        );
      }
      if (!res.ok) {
        await res.body?.cancel?.();
        throw new MuzoApiError(`Muzo search failed (HTTP ${res.status})`, 502);
      }

      const body = await res.json().catch(() => null);
      if (!body || !Array.isArray(body.items)) {
        throw new MuzoApiError("Muzo search returned an invalid response", 502);
      }

      const seen = new Set();
      const tracks = [];
      for (const item of body.items) {
        const mapped = mapMuzoTrack(item, qualityMode);
        if (!mapped || seen.has(mapped.id)) continue;
        seen.add(mapped.id);
        tracks.push(mapped);
        if (mapped.duration) {
          durationCache.set(mapped.id, mapped.duration, DURATION_TTL_MS, nowFn());
        }
        if (tracks.length >= count) break;
      }

      searchCache.set(cacheKey, tracks, SEARCH_TTL_MS, nowFn());
      return tracks;
    })().finally(() => {
      inflightSearches.delete(cacheKey);
    });

    inflightSearches.set(cacheKey, job);
    return job;
  }

  async function lookupStreamUrlsFromApi(id, apiKey) {
    const cached = apiUrlsCache.get(id, nowFn());
    if (cached) return cached;

    checkRateLimitCooldown();
    let res;
    try {
      res = await fetchWithTimeout(
        fetchImpl,
        `${apiBase}/stream?id=${encodeURIComponent(id)}`,
        { headers: authHeaders(apiKey, { accept: "application/json" }) },
        API_TIMEOUT_MS
      );
    } catch (err) {
      throw new MuzoApiError(
        `Muzo stream lookup unreachable: ${redactSecret(err?.message || "network error", apiKey)}`,
        502
      );
    }

    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel?.();
      throw new MuzoApiError("Muzo API key was rejected (HTTP " + res.status + ")", res.status);
    }
    if (res.status === 429) {
      const retrySec = recordRateLimit(res);
      await res.body?.cancel?.();
      throw new MuzoApiError("Muzo quota or rate limit reached", 429, retrySec);
    }
    if (res.status === 404) {
      await res.body?.cancel?.();
      return { losslessUrls: [], m4aUrls: [], notFound: true };
    }
    if (!res.ok) {
      await res.body?.cancel?.();
      throw new MuzoApiError(`Muzo stream lookup failed (HTTP ${res.status})`, 502);
    }

    const payload = await res.json().catch(() => null);
    if (!payload || typeof payload !== "object") {
      throw new MuzoApiError("Muzo stream lookup returned invalid JSON", 502);
    }

    const available = payload.available && typeof payload.available === "object" ? payload.available : {};
    const losslessUrls =
      available.lossless === false
        ? []
        : collectHttpsUrls(payload.losslessUrl, payload.losslessUrls);
    const m4aUrls =
      available.m4a === false
        ? []
        : collectHttpsUrls(payload.m4aUrl, payload.m4aUrls);

    rememberCdnOrigins([...losslessUrls, ...m4aUrls]);

    const firstUrl = losslessUrls[0] || m4aUrls[0];
    const ttl = firstUrl ? expiryTtlFromUrl(firstUrl, nowFn()) : STREAM_TTL_MS;
    const result = { losslessUrls, m4aUrls, notFound: losslessUrls.length === 0 && m4aUrls.length === 0 };
    apiUrlsCache.set(id, result, ttl, nowFn());
    return result;
  }

  async function probeCandidate(url, apiKey, expectFlac) {
    try {
      const res = await fetchWithTimeout(
        fetchImpl,
        url,
        {
          method: "GET",
          headers: authHeaders(apiKey, {
            range: expectFlac ? "bytes=0-63" : "bytes=0-0",
          }),
        },
        PROBE_TIMEOUT_MS
      );
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel?.();
        return { ok: false, authFailed: true, status: res.status };
      }
      if (!res.ok && res.status !== 206) {
        await res.body?.cancel?.();
        return { ok: false, status: res.status };
      }
      const totalBytes = parseTotalBytesFromContentRange(res.headers.get("content-range"));
      const contentType = res.headers.get("content-type") || "";
      let flacInfo = null;
      if (expectFlac) {
        const buf = new Uint8Array(await res.arrayBuffer());
        flacInfo = parseFlacStreamInfo(buf.subarray(0, 64));
      } else {
        await res.body?.cancel?.();
      }
      return { ok: true, status: res.status, url, totalBytes, contentType, flacInfo };
    } catch {
      return { ok: false, status: 0 };
    }
  }

  function cdnUrlFor(origin, id, fmt) {
    const encoded = encodeURIComponent(id);
    return fmt === "m4a"
      ? `${origin}/muzo/cdn/m4a/stream/${encoded}`
      : `${origin}/muzo/cdn/flac/lossless/${encoded}`;
  }

  async function resolveStreamMeta({ id, apiKey, qualityMode = "lossless", configuredCdns = DEFAULT_CDNS }) {
    const cacheKey = `${qualityMode}:${id}`;
    const cached = streamMetaCache.get(cacheKey, nowFn());
    if (cached) return cached;
    if (inflightStreams.has(cacheKey)) return inflightStreams.get(cacheKey);

    const job = (async () => {
      const cdns = activeCdns(configuredCdns);
      const wantM4a = qualityMode === "high";
      const knownDuration = durationCache.get(id, nowFn()) ?? null;

      let chosen = null;
      let fmt = wantM4a ? "m4a" : "flac";
      let authErrorStatus = null;

      // Step 1: Zero-API-credit edge CDN probe (first FLAC unless quality=high).
      const tryList = async (urls, isFlac) => {
        for (const u of urls) {
          const probe = await probeCandidate(u, apiKey, isFlac);
          if (probe.authFailed) {
            authErrorStatus = probe.status;
            return null;
          }
          if (probe.ok) return probe;
        }
        return null;
      };

      if (!wantM4a) {
        const flacCdnUrls = cdns.map((origin) => cdnUrlFor(origin, id, "flac"));
        chosen = await tryList(flacCdnUrls, true);
        fmt = "flac";
      } else {
        const m4aCdnUrls = cdns.map((origin) => cdnUrlFor(origin, id, "m4a"));
        chosen = await tryList(m4aCdnUrls, false);
        fmt = "m4a";
      }

      if (authErrorStatus) {
        throw new MuzoApiError(`Muzo API key was rejected (HTTP ${authErrorStatus})`, authErrorStatus);
      }

      // Step 2: Dynamic API lookup if edge CDNs missed (handles CDN rotation and M4A fallback).
      let apiResult = null;
      if (!chosen) {
        apiResult = await lookupStreamUrlsFromApi(id, apiKey);
        if (!wantM4a && apiResult.losslessUrls.length > 0) {
          chosen = await tryList(apiResult.losslessUrls, true);
          fmt = "flac";
        }
        if (!chosen && !authErrorStatus && apiResult.m4aUrls.length > 0) {
          chosen = await tryList(apiResult.m4aUrls, false);
          fmt = "m4a";
        }
      }

      // Step 3: If lossless was wanted and API returned nothing, still try M4A CDN directly (0 credits).
      if (!chosen && !wantM4a && !apiResult) {
        const m4aCdnUrls = cdns.map((origin) => cdnUrlFor(origin, id, "m4a"));
        chosen = await tryList(m4aCdnUrls, false);
        if (chosen) fmt = "m4a";
      }

      if (authErrorStatus) {
        throw new MuzoApiError(`Muzo API key was rejected (HTTP ${authErrorStatus})`, authErrorStatus);
      }

      if (!chosen) {
        throw new MuzoApiError(
          "This track is not yet available in Muzo's lossless cache and has been queued for ingestion.",
          404
        );
      }

      let meta;
      if (fmt === "flac") {
        const flacMeta = describeFlacQuality(chosen.flacInfo, chosen.totalBytes, knownDuration);
        meta = {
          upstreamUrl: chosen.url,
          format: "flac",
          codec: "flac",
          container: "flac",
          mimeType: "audio/flac",
          quality: flacMeta.quality,
          audioQuality: flacMeta.audioQuality,
          sampleRate: flacMeta.sampleRate,
          bitDepth: flacMeta.bitDepth,
          bitrate: flacMeta.bitrate,
        };
      } else {
        const bitrateBps =
          chosen.totalBytes && knownDuration && knownDuration > 1
            ? Math.round((chosen.totalBytes * 8) / knownDuration)
            : 256_000;
        meta = {
          upstreamUrl: chosen.url,
          format: "m4a",
          codec: "aac",
          container: "mp4",
          mimeType: "audio/mp4",
          quality: "High AAC",
          audioQuality: "HIGH",
          bitrate: bitrateBps > 10_000 && bitrateBps < 2_000_000 ? bitrateBps : 256_000,
        };
      }

      streamMetaCache.set(cacheKey, meta, expiryTtlFromUrl(chosen.url, nowFn()), nowFn());
      return meta;
    })().finally(() => {
      inflightStreams.delete(cacheKey);
    });

    inflightStreams.set(cacheKey, job);
    return job;
  }

  async function fetchAudioUpstream({ request, id, fmt = "flac", apiKey, configuredCdns = DEFAULT_CDNS }) {
    const headers = authHeaders(apiKey);
    for (const h of ["range", "if-range"]) {
      const value = request.headers.get(h);
      if (value) headers[h] = value;
    }

    const candidates = [];
    const metaKey = fmt === "m4a" ? `high:${id}` : `lossless:${id}`;
    const cachedMeta = streamMetaCache.get(metaKey, nowFn());
    if (cachedMeta?.upstreamUrl) {
      candidates.push(cachedMeta.upstreamUrl);
    }
    const cachedApi = apiUrlsCache.get(id, nowFn());
    if (cachedApi) {
      candidates.push(...(fmt === "m4a" ? cachedApi.m4aUrls : cachedApi.losslessUrls));
    }
    for (const origin of activeCdns(configuredCdns)) {
      candidates.push(cdnUrlFor(origin, id, fmt));
    }

    const uniqueCandidates = [...new Set(candidates)];
    let res = null;
    let lastError = null;

    const tryCandidates = async (list) => {
      for (const target of list) {
        try {
          const next = await fetchImpl(target, { method: request.method, headers });
          if (res && res !== next) await res.body?.cancel?.();
          res = next;
          if (res.ok || res.status === 206 || res.status === 416) {
            return true;
          }
          if (res.status === 401 || res.status === 403) {
            return false;
          }
        } catch (err) {
          lastError = err;
        }
      }
      return false;
    };

    let matched = await tryCandidates(uniqueCandidates);

    // If every candidate failed and we haven't checked /api/v1/stream yet, try dynamic discovery.
    if (!matched && (!res || (res.status !== 401 && res.status !== 403)) && !cachedApi) {
      try {
        const discovered = await lookupStreamUrlsFromApi(id, apiKey);
        const fresh = (fmt === "m4a" ? discovered.m4aUrls : discovered.losslessUrls).filter(
          (u) => !uniqueCandidates.includes(u)
        );
        if (fresh.length > 0) {
          matched = await tryCandidates(fresh);
        }
      } catch (err) {
        lastError = err;
      }
    }

    if (!res) {
      throw new MuzoApiError(
        `Audio CDN unreachable: ${redactSecret(lastError?.message || "network error", apiKey)}`,
        502
      );
    }

    return res;
  }

  async function checkUsage(apiKey) {
    let res;
    try {
      res = await fetchWithTimeout(
        fetchImpl,
        `${apiBase}/user/usage`,
        { headers: authHeaders(apiKey, { accept: "application/json" }) },
        API_TIMEOUT_MS
      );
    } catch (err) {
      throw new MuzoApiError(
        `Muzo usage endpoint unreachable: ${redactSecret(err?.message || "network error", apiKey)}`,
        502
      );
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel?.();
      throw new MuzoApiError(`Muzo API key was rejected (HTTP ${res.status})`, res.status);
    }
    if (res.status === 429) {
      const retrySec = recordRateLimit(res);
      await res.body?.cancel?.();
      throw new MuzoApiError("Muzo rate limit reached", 429, retrySec);
    }
    if (!res.ok) {
      await res.body?.cancel?.();
      throw new MuzoApiError(`Muzo usage lookup failed (HTTP ${res.status})`, 502);
    }
    const data = await res.json().catch(() => ({}));
    return {
      ok: true,
      usageToday: Number.isFinite(Number(data?.usageToday)) ? Number(data.usageToday) : null,
      dailyLimit: Number.isFinite(Number(data?.dailyLimit)) ? Number(data.dailyLimit) : null,
      remainingToday: Number.isFinite(Number(data?.remainingToday)) ? Number(data.remainingToday) : null,
      streamLimit: data?.streamLimit ?? "unlimited",
    };
  }

  return {
    searchTracks,
    resolveStreamMeta,
    fetchAudioUpstream,
    checkUsage,
    queueCatalog,
  };
}
