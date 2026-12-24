// Optional Node.js 22+ self-hosted runner for local testing or VPS hosting.
// Usage:
//   MUZO_API_KEY=... ADDON_TOKEN=... PORT=8787 node src/local-server.js

import http from "node:http";
import { Readable } from "node:stream";
import worker from "./index.js";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const env = {
  MUZO_API_KEY: process.env.MUZO_API_KEY || "",
  ADDON_TOKEN: process.env.ADDON_TOKEN || "",
  MUZO_CDNS: process.env.MUZO_CDNS || "",
};

if (!env.ADDON_TOKEN || !env.MUZO_API_KEY) {
  console.error("Set both MUZO_API_KEY and ADDON_TOKEN environment variables before starting.");
  process.exit(1);
}

const server = http.createServer(async (req, res) => {
  try {
    const proto = req.headers["x-forwarded-proto"] || "http";
    const host = req.headers["x-forwarded-host"] || req.headers.host || `${HOST}:${PORT}`;
    const url = `${proto}://${host}${req.url || "/"}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) headers.set(k, v.join(", "));
      else if (typeof v === "string") headers.set(k, v);
    }

    const request = new Request(url, { method: req.method, headers });
    const response = await worker.fetch(request, env, null);

    res.statusCode = response.status;
    response.headers.forEach((value, key) => res.setHeader(key, value));
    if (!response.body || req.method === "HEAD") {
      res.end();
      return;
    }
    Readable.fromWeb(response.body).pipe(res);
  } catch (err) {
    res.statusCode = 500;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "internal server error" }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Synergy BitChord addon listening on http://${HOST}:${PORT}`);
  console.log(`Manifest URL: http://${HOST}:${PORT}/<ADDON_TOKEN>/manifest.json`);
  console.log(`Health check: http://${HOST}:${PORT}/healthz`);
});
