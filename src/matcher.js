// Track normalization and metadata scoring for Eclipse/BitChord /resolve.

export function normalizeText(value) {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(feat|ft|featuring)\.?\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function tokenize(value) {
  const norm = normalizeText(value);
  return norm ? norm.split(" ") : [];
}

function tokenOverlap(a, b) {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of ta) {
    if (tb.has(t)) shared++;
  }
  return shared / Math.max(ta.size, tb.size);
}

/**
 * Score how well a candidate track matches a /resolve request.
 * Returns a numeric score (higher is better; < 0.45 is considered no match).
 */
export function scoreTrackMatch(candidate, { title = "", artist = "", durationSec = null } = {}) {
  const candTitle = normalizeText(candidate?.title || "");
  const wantTitle = normalizeText(title);
  if (!candTitle || !wantTitle) return 0;

  let score = 0;
  if (candTitle === wantTitle) {
    score += 0.6;
  } else if (candTitle.includes(wantTitle) || wantTitle.includes(candTitle)) {
    score += 0.42;
  } else {
    score += tokenOverlap(candTitle, wantTitle) * 0.48;
  }

  // Penalize mismatching edition tags (remix, live, karaoke, slowed, acoustic, cover)
  const editionWords = ["remix", "live", "karaoke", "slowed", "reverb", "acoustic", "cover", "instrumental", "nightcore"];
  for (const word of editionWords) {
    const inCand = candTitle.split(" ").includes(word);
    const inWant = wantTitle.split(" ").includes(word);
    if (inCand !== inWant) {
      score -= 0.18;
    }
  }

  const wantArtist = normalizeText(artist);
  const candArtist = normalizeText(candidate?.artist || "");
  if (wantArtist && candArtist) {
    if (candArtist === wantArtist || candArtist.includes(wantArtist) || wantArtist.includes(candArtist)) {
      score += 0.3;
    } else {
      score += tokenOverlap(candArtist, wantArtist) * 0.25;
    }
  }

  if (Number.isFinite(durationSec) && durationSec > 0 && Number.isFinite(candidate?.duration) && candidate.duration > 0) {
    const diff = Math.abs(candidate.duration - durationSec);
    if (diff <= 3) score += 0.15;
    else if (diff <= 10) score += 0.08;
    else if (diff > 30) score -= 0.25;
  }

  return score;
}

export function pickBestMatch(tracks, query, minScore = 0.45) {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  let best = null;
  let bestScore = -Infinity;
  for (const track of tracks) {
    const score = scoreTrackMatch(track, query);
    if (score > bestScore) {
      bestScore = score;
      best = track;
    }
  }
  return bestScore >= minScore ? best : null;
}
