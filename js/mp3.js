// Checks that a file is an MP3 before it is committed, and measures it.
// Readers' pages and the site's R2 copy serve every clip as audio/mpeg.

/** Where the audio starts: after an ID3v2 tag, if there is one. */
function audioStart(bytes) {
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
    return 10 + size + (bytes[5] & 0x10 ? 10 : 0);
  }
  return 0;
}

/**
 * True when the bytes look like MP3: an MPEG audio frame header right after
 * any ID3 tag. WAV ("RIFF"), Ogg and M4A files fail.
 * @param {ArrayBuffer} buffer
 */
export function looksLikeMp3(buffer) {
  const bytes = new Uint8Array(buffer);
  const start = audioStart(bytes);
  if (start + 4 > bytes.length) return false;
  const b1 = bytes[start + 1];
  const layer = (b1 >> 1) & 0x03;
  return bytes[start] === 0xff && (b1 & 0xe0) === 0xe0 && layer !== 0;
}

let context = null;

/**
 * The clip's length in milliseconds, or null if the browser can't decode it.
 * @param {ArrayBuffer} buffer
 */
export async function durationMs(buffer) {
  try {
    context ??= new (window.AudioContext || window.webkitAudioContext)();
    const decoded = await context.decodeAudioData(buffer.slice(0));
    return Math.round(decoded.duration * 1000);
  } catch {
    return null;
  }
}
