import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { describeFlacQuality, parseFlacStreamInfo, parseTotalBytesFromContentRange } from "../src/flac.js";
import { createWorker } from "../src/index.js";
import { pickBestMatch, scoreTrackMatch } from "../src/matcher.js";
import { createMuzoClient } from "../src/muzo.js";
import { constantTimeEqual, signAudioLink, verifyAudioLink } from "../src/security.js";

const TEST_TOKEN = "test-addon-secret-token";
const TEST_KEY = "muzo_test_1234567890abcdef1234567890abcdef";
const TEST_ENV = { ADDON_TOKEN: TEST_TOKEN, MUZO_API_KEY: TEST_KEY };
const ORIGIN = "https://addon.example.workers.dev";
const BASE = `${ORIGIN}/${TEST_TOKEN}`;

function makeFlacHeader({ sampleRate = 96000, channels = 2, bitDepth = 24, totalSamples = 20_000_000 } = {}) {
  const buf = new Uint8Array(42);
  buf[0] = 0x66; // f
  buf[1] = 0x4c; // L
  buf[2] = 0x61; // a
  buf[3] = 0x43; // C
  buf[4] = 0x80; // last metadata block = 1, type = 0 (STREAMINFO)
  buf[5] = 0x00;
  buf[6] = 0x00;
  buf[7] = 34; // STREAMINFO length = 34
  // offset 18..21: 20-bit sampleRate | 3-bit (channels-1) | 5-bit (bitDepth-1) | 4-bit totalSamples high
  buf[18] = (sampleRate >>> 12) & 0xff;
  buf[19] = (sampleRate >>> 4) & 0xff;
  const srLow = sampleRate & 0x0f;
  const ch = (channels - 1) & 0x07;
  const bd = bitDepth - 1;
  const bdHigh = (bd >>> 4) & 0x01;
  const bdLow = bd & 0x0f;
  const high4 = Math.floor(totalSamples / 0x100000000) & 0x0f;
  const low32 = totalSamples >>> 0;
  buf[20] = (srLow << 4) | (ch << 1) | bdHigh;
  buf[21] = (bdLow << 4) | high4;
  buf[22] = (low32 >>> 24) & 0xff;
  buf[23] = (low32 >>> 16) & 0xff;
  buf[24] = (low32 >>> 8) & 0xff;
  buf[25] = low32 & 0xff;
  return buf;
}

describe("FLAC STREAMINFO parsing", () => {
  it("parses standard CD-quality 16-bit/44.1kHz FLAC", () => {
    const hdr = makeFlacHeader({ sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: 44100 * 180 });
    const info = parseFlacStreamInfo(hdr);
    assert.deepEqual(info, { sampleRate: 44100, bitDepth: 16, channels: 2, totalSamples: 44100 * 180 });
    const desc = describeFlacQuality(info, 22_000_000, 180);
    assert.equal(desc.audioQuality, "LOSSLESS");
    assert.equal(desc.isHiRes, false);
    assert.equal(desc.quality, "Lossless 16-bit/44.1kHz");
    assert.equal(desc.bitrate, Math.round((22_000_000 * 8) / 180));
  });

  it("classifies 24-bit/96kHz FLAC as HI_RES_LOSSLESS", () => {
    const hdr = makeFlacHeader({ sampleRate: 96000, channels: 2, bitDepth: 24, totalSamples: 96000 * 240 });
    const info = parseFlacStreamInfo(hdr);
    const desc = describeFlacQuality(info, 90_000_000, null);
    assert.equal(desc.audioQuality, "HI_RES_LOSSLESS");
    assert.equal(desc.isHiRes, true);
    assert.equal(desc.quality, "Hi-Res Lossless 24-bit/96kHz");
    assert.equal(desc.bitrate, Math.round((90_000_000 * 8) / 240));
  });

  it("classifies 24-bit/44.1kHz as HI_RES_LOSSLESS", () => {
    const info = parseFlacStreamInfo(makeFlacHeader({ sampleRate: 44100, bitDepth: 24 }));
    assert.equal(describeFlacQuality(info).audioQuality, "HI_RES_LOSSLESS");
  });

  it("rejects non-FLAC or truncated buffers", () => {
    assert.equal(parseFlacStreamInfo(new Uint8Array(10)), null);
    const bad = makeFlacHeader();
    bad[0] = 0x49; // 'I' (ID3)
    assert.equal(parseFlacStreamInfo(bad), null);
    const wrongBlock = makeFlacHeader();
    wrongBlock[4] = 0x04; // VORBIS_COMMENT
    assert.equal(parseFlacStreamInfo(wrongBlock), null);
  });

  it("parses Content-Range total bytes", () => {
    assert.equal(parseTotalBytesFromContentRange("bytes 0-63/31415926"), 31415926);
    assert.equal(parseTotalBytesFromContentRange("bytes 0-63/*"), null);
    assert.equal(parseTotalBytesFromContentRange(null), null);
  });
});

describe("Security helpers", () => {
  it("compares strings in constant time", async () => {
    assert.equal(await constantTimeEqual("abc123", "abc123"), true);
    assert.equal(await constantTimeEqual("abc123", "abc124"), false);
    assert.equal(await constantTimeEqual("short", "longer-string"), false);
  });

  it("signs and verifies playback links and rejects tampering/expiry", async () => {
    const now = 1_700_000_000;
    const exp = now + 3600;
    const sig = await signAudioLink(TEST_TOKEN, "dQw4w9WgXcQ", "flac", exp);
    assert.equal((await verifyAudioLink(TEST_TOKEN, "dQw4w9WgXcQ", "flac", String(exp), sig, now)).ok, true);
    assert.equal((await verifyAudioLink(TEST_TOKEN, "dQw4w9WgXcQ", "m4a", String(exp), sig, now)).ok, false);
    assert.equal((await verifyAudioLink(TEST_TOKEN, "dQw4w9WgXcQ", "flac", String(exp), sig, exp + 1)).ok, false);
    assert.equal((await verifyAudioLink(TEST_TOKEN, "other123456", "flac", String(exp), sig, now)).ok, false);
  });
});

describe("Matcher", () => {
  it("prefers exact title/artist/duration and rejects edition mismatch", () => {
    const candidates = [
      { id: "aaaaaaaaaaa", title: "Get Lucky (Remix)", artist: "Daft Punk", duration: 300 },
      { id: "bbbbbbbbbbb", title: "Get Lucky", artist: "Daft Punk, Pharrell Williams", duration: 248 },
    ];
    const best = pickBestMatch(candidates, { title: "Get Lucky", artist: "Daft Punk", durationSec: 247 });
    assert.equal(best?.id, "bbbbbbbbbbb");
    assert.ok(scoreTrackMatch(candidates[1], { title: "Get Lucky", artist: "Daft Punk" }) > 0.8);
    assert.equal(pickBestMatch(candidates, { title: "Completely Different Song", artist: "Nobody" }), null);
  });
});

describe("Worker endpoints & contract", () => {
  it("exposes /healthz publicly and hides everything else behind ADDON_TOKEN", async () => {
    const worker = createWorker({ fetchImpl: async () => new Response("unexpected", { status: 500 }) });

    const health = await worker.fetch(new Request(`${ORIGIN}/healthz`), TEST_ENV);
    assert.equal(health.status, 200);
    const hBody = await health.json();
    assert.equal(hBody.ok, true);
    assert.equal(hBody.configured, true);
    assert.ok(!JSON.stringify(hBody).includes(TEST_KEY));

    const healthAlias = await worker.fetch(new Request(`${ORIGIN}/health`), TEST_ENV);
    assert.equal(healthAlias.status, 200);
    assert.deepEqual(await healthAlias.json(), hBody);

    const badToken = await worker.fetch(new Request(`${ORIGIN}/wrong/manifest.json`), TEST_ENV);
    assert.equal(badToken.status, 404);

    const traversal = await worker.fetch(new Request(`${BASE}/..%2Fhealthz`), TEST_ENV);
    assert.equal(traversal.status, 404);

    const badEnc = await worker.fetch(new Request(`${BASE}/%E0%A4%A`), TEST_ENV);
    assert.equal(badEnc.status, 404);
  });

  it("returns a valid BitChord/Eclipse manifest", async () => {
    const worker = createWorker({ fetchImpl: async () => new Response("unexpected", { status: 500 }) });
    const res = await worker.fetch(new Request(`${BASE}/manifest.json`), TEST_ENV);
    assert.equal(res.status, 200);
    const m = await res.json();
    assert.equal(m.id, "app.synergy.hires");
    assert.equal(m.name, "Synergy");
    assert.ok(m.resources.includes("search"));
    assert.ok(m.resources.includes("stream"));
    assert.ok(m.resources.includes("resolve"));
    assert.equal(m.allowDownloads, true);
    assert.equal(m.bitchordAuth, undefined);
    assert.equal(m.settings[0].key, "quality");
    assert.equal(m.settings[0].options.length, 2);

    const head = await worker.fetch(new Request(`${BASE}/manifest.json`, { method: "HEAD" }), TEST_ENV);
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  });

  it("caches searches, deduplicates in-flight queries, and warms stream/add", async () => {
    let searchCalls = 0;
    const addCalls = [];
    const fetchImpl = async (url, init) => {
      const u = new URL(url);
      if (u.pathname === "/api/v1/ytm/search") {
        searchCalls++;
        assert.equal(init.headers.authorization, `Bearer ${TEST_KEY}`);
        return new Response(
          JSON.stringify({
            items: [
              {
                videoId: "5NV6Rdv1a3I",
                title: "Get Lucky",
                artists: [{ name: "Daft Punk" }, { name: "Pharrell Williams" }],
                album: { name: "Random Access Memories" },
                duration: "4:08",
                thumbnails: [
                  { url: "https://img.example.com/small.jpg", width: 120 },
                  { url: "https://img.example.com/big.jpg", width: 544 },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (u.pathname === "/api/v1/stream/add") {
        addCalls.push(u.searchParams.get("id"));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    const worker = createWorker({ fetchImpl });

    const [r1, r2] = await Promise.all([
      worker.fetch(new Request(`${BASE}/search?q=get+lucky`), TEST_ENV, ctx),
      worker.fetch(new Request(`${BASE}/search?q=get+lucky`), TEST_ENV, ctx),
    ]);
    await Promise.all(waits);

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(searchCalls, 1);
    assert.deepEqual(addCalls, ["5NV6Rdv1a3I"]);

    const body = await r1.json();
    assert.equal(body.tracks.length, 1);
    assert.deepEqual(body.tracks[0], {
      id: "5NV6Rdv1a3I",
      title: "Get Lucky",
      artist: "Daft Punk, Pharrell Williams",
      album: "Random Access Memories",
      duration: 248,
      artworkURL: "https://img.example.com/big.jpg",
      format: "flac",
      audioQuality: "LOSSLESS",
      infoText: "FLAC",
    });

    // Cached repeat call spends 0 additional API requests
    const r3 = await worker.fetch(new Request(`${BASE}/search?q=get+lucky`), TEST_ENV, ctx);
    assert.equal(r3.status, 200);
    assert.equal(searchCalls, 1);
  });

  it("handles /resolve using cached search results", async () => {
    const fetchImpl = async () =>
      new Response(
        JSON.stringify({
          items: [
            { videoId: "5NV6Rdv1a3I", title: "Get Lucky", artist: "Daft Punk", durationSeconds: 248 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    const worker = createWorker({ fetchImpl });
    const res = await worker.fetch(
      new Request(`${BASE}/resolve?title=Get+Lucky&artist=Daft+Punk&durationMs=248000`),
      TEST_ENV
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.item?.id, "5NV6Rdv1a3I");
  });

  it("probes FLAC STREAMINFO header and reports true Hi-Res metadata with signed link", async () => {
    const hiResHeader = makeFlacHeader({ sampleRate: 96000, bitDepth: 24, totalSamples: 96000 * 240 });
    const fetchImpl = async (url, init) => {
      const u = new URL(url);
      if (u.pathname === "/muzo/cdn/flac/lossless/5NV6Rdv1a3I") {
        assert.equal(init.headers.authorization, `Bearer ${TEST_KEY}`);
        if (init.headers.range === "bytes=0-63") {
          return new Response(hiResHeader, {
            status: 206,
            headers: {
              "content-type": "audio/flac",
              "content-range": "bytes 0-63/90000000",
            },
          });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 206,
          headers: {
            "content-type": "audio/flac",
            "content-range": "bytes 100-103/90000000",
            "accept-ranges": "bytes",
          },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const now = 1_700_000_000_000;
    const worker = createWorker({ fetchImpl, nowFn: () => now });
    const res = await worker.fetch(new Request(`${BASE}/stream/5NV6Rdv1a3I`), TEST_ENV);
    assert.equal(res.status, 200);
    const stream = await res.json();

    assert.equal(stream.format, "flac");
    assert.equal(stream.codec, "flac");
    assert.equal(stream.container, "flac");
    assert.equal(stream.manifest, "none");
    assert.equal(stream.encrypted, false);
    assert.equal(stream.audioQuality, "HI_RES_LOSSLESS");
    assert.equal(stream.sampleRate, 96000);
    assert.equal(stream.bitDepth, 24);
    assert.equal(stream.bitrate, Math.round((90_000_000 * 8) / 240));
    assert.ok(stream.url.includes("/audio/5NV6Rdv1a3I?fmt=flac&exp="));
    assert.ok(!JSON.stringify(stream).includes(TEST_KEY));

    // Play the signed URL with Range forwarding
    const audioRes = await worker.fetch(
      new Request(stream.url, { headers: { Range: "bytes=100-103" } }),
      TEST_ENV
    );
    assert.equal(audioRes.status, 206);
    assert.equal(audioRes.headers.get("content-range"), "bytes 100-103/90000000");
    assert.equal(audioRes.headers.get("accept-ranges"), "bytes");
    assert.equal((await audioRes.arrayBuffer()).byteLength, 4);

    // Reject tampered signature
    const tampered = await worker.fetch(new Request(stream.url + "tamper"), TEST_ENV);
    assert.equal(tampered.status, 403);
  });

  it("falls back dynamically to /api/v1/stream when default CDNs miss", async () => {
    const flacHdr = makeFlacHeader({ sampleRate: 44100, bitDepth: 16, totalSamples: 44100 * 200 });
    const fetchImpl = async (url) => {
      const u = new URL(url);
      if (u.hostname === "data.kouzu.in" && u.pathname === "/api/v1/stream") {
        return new Response(
          JSON.stringify({
            available: { lossless: true, m4a: true },
            losslessUrl: "https://fresh-cdn.example.workers.dev/muzo/cdn/flac/lossless/5NV6Rdv1a3I",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (u.hostname === "fresh-cdn.example.workers.dev") {
        return new Response(flacHdr, {
          status: 206,
          headers: { "content-type": "audio/flac", "content-range": "bytes 0-63/24000000" },
        });
      }
      return new Response("miss", { status: 404 });
    };

    const worker = createWorker({ fetchImpl });
    const res = await worker.fetch(new Request(`${BASE}/stream/5NV6Rdv1a3I`), TEST_ENV);
    assert.equal(res.status, 200);
    const stream = await res.json();
    assert.equal(stream.audioQuality, "LOSSLESS");
    assert.equal(stream.sampleRate, 44100);
    assert.equal(stream.bitDepth, 16);
  });

  it("supports high (AAC/M4A) mode and falls back from uncached lossless to stream/add 404", async () => {
    const queued = [];
    const fetchImpl = async (url) => {
      const u = new URL(url);
      if (u.pathname === "/muzo/cdn/m4a/stream/5NV6Rdv1a3I") {
        return new Response(new Uint8Array([0]), {
          status: 206,
          headers: { "content-type": "audio/mp4", "content-range": "bytes 0-0/5000000" },
        });
      }
      if (u.pathname === "/api/v1/stream/add") {
        queued.push(u.searchParams.get("id"));
        return new Response("{}", { status: 200 });
      }
      return new Response("miss", { status: 404 });
    };
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    const worker = createWorker({ fetchImpl });

    const aac = await worker.fetch(new Request(`${BASE}/stream/5NV6Rdv1a3I?quality=high`), TEST_ENV, ctx);
    assert.equal(aac.status, 200);
    const aacBody = await aac.json();
    assert.equal(aacBody.format, "m4a");
    assert.equal(aacBody.codec, "aac");
    assert.equal(aacBody.audioQuality, "HIGH");
    assert.equal(aacBody.encrypted, false);

    const missing = await worker.fetch(new Request(`${BASE}/stream/missing1234`), TEST_ENV, ctx);
    await Promise.all(waits);
    assert.equal(missing.status, 404);
    assert.deepEqual(queued, ["missing1234"]);
  });

  it("propagates 429 cooldown with Retry-After and supports /usage", async () => {
    let calls = 0;
    const now = 1_700_000_000_000;
    const fetchImpl = async (url) => {
      const u = new URL(url);
      calls++;
      if (u.pathname === "/api/v1/user/usage") {
        return new Response(
          JSON.stringify({ usageToday: 12, dailyLimit: 100, remainingToday: 88, streamLimit: "unlimited" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("rate limited", { status: 429, headers: { "retry-after": "30" } });
    };

    const muzo = createMuzoClient({ fetchImpl, nowFn: () => now });
    const worker = createWorker({ muzo, nowFn: () => now });

    const usageRes = await worker.fetch(new Request(`${BASE}/usage`), TEST_ENV);
    assert.equal(usageRes.status, 200);
    const usage = await usageRes.json();
    assert.equal(usage.remainingToday, 88);
    assert.equal(calls, 1);

    const first429 = await worker.fetch(new Request(`${BASE}/search?q=first`), TEST_ENV);
    assert.equal(first429.status, 429);
    assert.equal(first429.headers.get("retry-after"), "30");
    assert.equal(calls, 2);

    // Second search during cooldown does not hit upstream Muzo
    const second429 = await worker.fetch(new Request(`${BASE}/search?q=second`), TEST_ENV);
    assert.equal(second429.status, 429);
    assert.equal(calls, 2);
  });

  it("validates track ids strictly and never leaks MUZO_API_KEY in errors", async () => {
    const fetchImpl = async () => {
      throw new Error(`upstream failed with key ${TEST_KEY}`);
    };
    const worker = createWorker({ fetchImpl });

    const badId = await worker.fetch(new Request(`${BASE}/stream/not-valid`), TEST_ENV);
    assert.equal(badId.status, 400);

    const errRes = await worker.fetch(new Request(`${BASE}/search?q=boom`), TEST_ENV);
    assert.equal(errRes.status, 502);
    const errText = await errRes.text();
    assert.ok(!errText.includes(TEST_KEY), "API key must never appear in error output");
  });
});
