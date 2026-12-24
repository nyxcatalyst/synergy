# Muzo Lossless & Hi-Res — BitChord Addon

A personal Cloudflare Worker (also runnable on Node.js 22+) that implements the **BitChord / Eclipse** addon specification (`manifest.json`, `search`, `resolve`, `stream`, `audio`, `usage`) backed by **Muzo Data** (`data.kouzu.in`).

## What it does

- **Lossless & Hi-Res FLAC detection**: probes the first 64 bytes (`STREAMINFO` header) of each FLAC stream via a `Range: bytes=0-63` request to report the real `sampleRate`, `bitDepth`, `bitrate` (in bits/sec), and `HI_RES_LOSSLESS` (>16-bit or >48kHz) vs `LOSSLESS` tier.
- **Zero-API-credit playback & dynamic CDN fallback**: streams directly from Muzo's edge CDN workers first so playback and seeking spend 0 Muzo API quota. If edge CDNs miss or rotate, it automatically refreshes URLs from `GET /api/v1/stream?id=...` and caches newly discovered origins.
- **AAC/M4A quality option & fallback**: declares a `quality` setting (`lossless` or `high`) in `manifest.json` and falls back to AAC/M4A if a track lacks lossless FLAC.
- **Quota protection**: caches search results (10 min), deduplicates in-flight searches/probes, honors `429` + `Retry-After` cooldowns, and queues uncached tracks via Muzo's free `/api/v1/stream/add` endpoint.
- **Key privacy & security**: keeps `MUZO_API_KEY` solely in Worker secrets (never returned in URLs, headers, or error messages), gates every addon route behind a constant-time-verified `ADDON_TOKEN` path segment, and signs playback links with HMAC-SHA256 (6-hour lifetime for long tracks and paused queues).

## Deploy on Cloudflare Workers (Free Tier)

```bash
cd bitchord-muzo-addon

# 1. Sign in to Cloudflare (opens browser)
npx wrangler login

# 2. Store your secrets (never commit these!)
npx wrangler secret put MUZO_API_KEY
# Paste your Muzo API key when prompted

openssl rand -hex 16
# Copy the generated token, then run:
npx wrangler secret put ADDON_TOKEN
# Paste the generated token when prompted

# 3. Deploy
npx wrangler deploy
```

Wrangler will print your worker URL, e.g. `https://bitchord-muzo-addon.<your-subdomain>.workers.dev`.

## Connect to BitChord

1. Open BitChord → **Settings → Sources → Add an addon**.
2. Paste:
   ```text
   https://bitchord-muzo-addon.<your-subdomain>.workers.dev/<ADDON_TOKEN>/manifest.json
   ```
3. Tap **Test**, save, and move **Muzo Lossless & Hi-Res** to the top of your source order.
4. Set **Settings → Audio quality** to **Lossless** (or **Hi-Res Lossless** if available on your device/DAC).

## Endpoints

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /healthz` | Public | Lightweight liveness check (`configured` boolean only) |
| `GET /{token}/` | Token | Addon info & endpoint URLs |
| `GET /{token}/manifest.json` | Token | BitChord / Eclipse addon manifest |
| `GET /{token}/search?q=...` | Token | Search YouTube Music catalog via Muzo |
| `GET /{token}/resolve?title=...&artist=...&durationMs=...` | Token | Match a track by metadata |
| `GET /{token}/stream/{videoId}?quality=lossless\|high` | Token | Probe stream header & return signed playback URL |
| `GET/HEAD /{token}/audio/{videoId}?fmt=flac\|m4a&exp=...&sig=...` | Token + HMAC | Range-aware streaming audio proxy |
| `GET /{token}/usage` | Token | Check daily Muzo API quota usage |

## Local Development / Self-Hosting

Run unit tests (zero dependencies, no network needed):

```bash
npm test
```

Run locally with Wrangler:

```bash
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your MUZO_API_KEY and ADDON_TOKEN
npm run dev
```

Or run directly with Node.js 22+:

```bash
MUZO_API_KEY=... ADDON_TOKEN=... PORT=8787 npm start
```

## Security Notes

- **Never hardcode or commit `MUZO_API_KEY` or `ADDON_TOKEN`.** Treat your manifest URL like a password.
- If you ever pasted your live Muzo API key into a public chat or repo, consider rotating it in the [Muzo Data Console](https://data.kouzu.in/console).
- If your Muzo key has IP/origin allow-listing enabled, remove it for Cloudflare Workers since Workers egress from Cloudflare's IP pool.
