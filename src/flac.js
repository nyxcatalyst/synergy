// FLAC STREAMINFO header inspection and audio quality classification helpers.

/**
 * Parse a FLAC STREAMINFO metadata block from the opening bytes of a stream.
 * Requires at least the first 26 bytes (fLaC magic + block header + stream info fields).
 *
 * Returns { sampleRate, bitDepth, channels, totalSamples } or null if not valid FLAC.
 */
export function parseFlacStreamInfo(input) {
  if (!input) return null;
  const u = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (u.length < 26) return null;

  // 'fLaC' magic header (0x66 0x4C 0x61 0x43)
  if (u[0] !== 0x66 || u[1] !== 0x4c || u[2] !== 0x61 || u[3] !== 0x43) {
    return null;
  }

  // First metadata block must be STREAMINFO (type 0, ignoring last-block MSB bit 0x80)
  const blockType = u[4] & 0x7f;
  if (blockType !== 0) return null;

  const blockLen = (u[5] << 16) | (u[6] << 8) | u[7];
  if (blockLen < 34) return null;

  // Offset 18..21 holds:
  //   20 bits sampleRate
  //    3 bits (channels - 1)
  //    5 bits (bitDepth - 1)
  const sampleRate = (u[18] << 12) | (u[19] << 4) | ((u[20] & 0xf0) >>> 4);
  const channels = ((u[20] & 0x0e) >>> 1) + 1;
  const bitDepth = (((u[20] & 0x01) << 4) | ((u[21] & 0xf0) >>> 4)) + 1;

  if (sampleRate < 8000 || sampleRate > 768000) return null;
  if (bitDepth < 8 || bitDepth > 64) return null;
  if (channels < 1 || channels > 8) return null;

  let totalSamples = null;
  if (u.length >= 26) {
    const high4 = u[21] & 0x0f;
    const low32 =
      ((u[22] << 24) >>> 0) +
      ((u[23] << 16) >>> 0) +
      ((u[24] << 8) >>> 0) +
      (u[25] >>> 0);
    const combined = high4 * 0x100000000 + low32;
    if (combined > 0 && Number.isSafeInteger(combined)) {
      totalSamples = combined;
    }
  }

  return { sampleRate, bitDepth, channels, totalSamples };
}

/**
 * Parse total byte length from a Content-Range header like "bytes 0-63/31415926".
 */
export function parseTotalBytesFromContentRange(header) {
  if (typeof header !== "string") return null;
  const match = header.trim().match(/^bytes\s+\d+-\d+\/(\d+)$/i);
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

/**
 * Format sample rate in kHz without trailing zeroes (e.g. 44100 -> "44.1", 96000 -> "96").
 */
export function formatKhz(sampleRateHz) {
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) return "";
  const khz = sampleRateHz / 1000;
  return Number.isInteger(khz) ? String(khz) : khz.toFixed(1).replace(/\.0$/, "");
}

/**
 * Classify FLAC stream metadata into BitChord quality label and audioQuality tier.
 * Hi-Res is strictly >16-bit or >48kHz (standard CD is 16-bit/44.1kHz or 16-bit/48kHz).
 */
export function describeFlacQuality(info, totalBytes = null, durationSec = null) {
  const isHiRes = Boolean(info && (info.bitDepth > 16 || info.sampleRate > 48000));
  const audioQuality = isHiRes ? "HI_RES_LOSSLESS" : "LOSSLESS";

  let quality = "Lossless FLAC";
  if (info) {
    const prefix = isHiRes ? "Hi-Res Lossless" : "Lossless";
    quality = `${prefix} ${info.bitDepth}-bit/${formatKhz(info.sampleRate)}kHz`;
  }

  let effectiveDuration =
    Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null;
  if (!effectiveDuration && info?.totalSamples && info.sampleRate > 0) {
    effectiveDuration = info.totalSamples / info.sampleRate;
  }

  // BitChord reads bitrate > 3000 as bits per second.
  let bitrate = undefined;
  if (
    Number.isFinite(totalBytes) &&
    totalBytes > 0 &&
    Number.isFinite(effectiveDuration) &&
    effectiveDuration > 1
  ) {
    const bps = Math.round((totalBytes * 8) / effectiveDuration);
    if (bps > 10000 && bps < 50_000_000) {
      bitrate = bps;
    }
  }

  return {
    audioQuality,
    quality,
    isHiRes,
    sampleRate: info?.sampleRate,
    bitDepth: info?.bitDepth,
    channels: info?.channels,
    bitrate,
    durationSec: effectiveDuration ? Math.round(effectiveDuration) : undefined,
  };
}
