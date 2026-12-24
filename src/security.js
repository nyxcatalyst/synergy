// Security, validation, and HMAC link-signing helpers (Web Crypto API).

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const FILE_LINK_LIFETIME_SEC = 6 * 60 * 60; // 6 hours for long tracks & paused queues

const encoder = new TextEncoder();

export function isValidVideoId(id) {
  return typeof id === "string" && VIDEO_ID_RE.test(id);
}

export function safeHttpsUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const u = new URL(value.trim());
    if (u.protocol !== "https:" || u.username || u.password || !u.hostname) {
      return null;
    }
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

export function safeOrigin(value) {
  const href = safeHttpsUrl(value);
  if (!href) return null;
  try {
    return new URL(href).origin;
  } catch {
    return null;
  }
}

export function normalizeApiKey(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/^Bearer\s+/i, "").trim();
  if (!cleaned || cleaned.length > 512 || /[\r\n\s]/.test(cleaned)) {
    return "";
  }
  return cleaned;
}

/**
 * Constant-time string comparison via SHA-256 digests so neither length
 * nor prefix timing leaks secret values.
 */
export async function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function importHmacKey(secret) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`bitchord-muzo-link-key/v1\n${secret}`)
  );
  return crypto.subtle.importKey(
    "raw",
    digest,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

/**
 * Sign a short-lived playback URL bound to track ID, format, and expiry.
 * Derived from ADDON_TOKEN so no extra secret is required.
 */
export async function signAudioLink(secret, id, fmt, expSec) {
  const key = await importHmacKey(secret);
  const payload = encoder.encode(`bitchord-audio/v1\n${id}\n${fmt}\n${expSec}`);
  const sig = await crypto.subtle.sign("HMAC", key, payload);
  return toBase64Url(new Uint8Array(sig));
}

export async function verifyAudioLink(secret, id, fmt, rawExp, sig, nowSec = Math.floor(Date.now() / 1000)) {
  if (!secret || typeof rawExp !== "string" || typeof sig !== "string" || !sig) {
    return { ok: false, reason: "missing signature" };
  }
  if (!/^\d+$/.test(rawExp)) {
    return { ok: false, reason: "malformed expiry" };
  }
  const exp = Number(rawExp);
  if (!Number.isSafeInteger(exp) || exp < nowSec) {
    return { ok: false, reason: "link expired" };
  }
  if (exp > nowSec + FILE_LINK_LIFETIME_SEC + 60) {
    return { ok: false, reason: "expiry exceeds max lifetime" };
  }
  const expected = await signAudioLink(secret, id, fmt, exp);
  const ok = await constantTimeEqual(sig, expected);
  return ok ? { ok: true } : { ok: false, reason: "invalid signature" };
}

/**
 * Decode pathname segments strictly, rejecting dot segments or bad encoding.
 */
export function parsePathSegments(pathname) {
  if (!pathname || pathname.includes("\\") || pathname.includes("//")) {
    return null;
  }
  const parts = pathname.split("/").filter(Boolean);
  const decoded = [];
  for (const part of parts) {
    let seg;
    try {
      seg = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
      return null;
    }
    decoded.push(seg);
  }
  return decoded;
}

/**
 * Scrub accidental credential leaks from error messages before returning to callers.
 */
export function redactSecret(text, secret) {
  let out = String(text ?? "");
  if (secret && secret.length >= 6) {
    out = out.split(secret).join("[redacted]");
  }
  return out.replace(/muzo_[A-Za-z0-9_]{8,}/g, "[redacted]");
}
