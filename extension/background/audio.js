// Clips are stored and served as /audio/<slug>/<id>.mp3. VoiceWave names
// its files ".wav", but they are MP3 (ID3 tag, served as audio/mpeg; checked
// 2026-11-14), so they upload unchanged. toMp3 only checks that, so a format
// change on VoiceWave's side shows a clear error instead of uploading
// something the players can't use.
//
// VoiceWave's clips end only ~0.1 s after the last word, and some
// decoders drop the final frame or two, which clips that word. padMp3 adds
// silent frames to the end so the whole word is heard. mp3DurationMs lets
// the worker notice a clip that is far too short for its text.

export function base64FromBytes(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function bytesFromBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * The clip unchanged when it is an MP3 (starts with an ID3 tag or an MPEG
 * frame sync); throws otherwise.
 * @param {string} audioBase64
 * @param {string | null} [contentType] - Only used in the error message.
 */
export function toMp3(audioBase64, contentType) {
  const head = atob(audioBase64.slice(0, 8));
  const id3 = head.startsWith("ID3");
  const frameSync = head.charCodeAt(0) === 0xff && (head.charCodeAt(1) & 0xe0) === 0xe0;
  if (id3 || frameSync) return audioBase64;
  const kind = head.startsWith("RIFF") ? "real WAV" : contentType || "unknown";
  throw new Error(`VoiceWave sent ${kind} audio, not MP3. The extension needs an MP3 converter for this.`);
}

const BITRATES = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], // MPEG-1 Layer III
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], // MPEG-2/2.5 Layer III
};
const SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** The Layer III frame header at `offset`, or null. */
function frameAt(bytes, offset) {
  if (offset + 4 > bytes.length) return null;
  const [b0, b1, b2, b3] = bytes.subarray(offset, offset + 4);
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const version = (b1 >> 3) & 3; // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
  const layer = (b1 >> 1) & 3; // 1 = Layer III
  if (version === 1 || layer !== 1) return null;
  const mpeg1 = version === 3;
  const bitrate = BITRATES[mpeg1 ? 1 : 2][b2 >> 4];
  const sampleRate = SAMPLE_RATES[version][(b2 >> 2) & 3];
  if (!bitrate || !sampleRate) return null;
  const padding = (b2 >> 1) & 1;
  const mono = b3 >> 6 === 3;
  return {
    header: [b0, b1, b2, b3],
    length: Math.floor(((mpeg1 ? 144000 : 72000) * bitrate) / sampleRate) + padding,
    samples: mpeg1 ? 1152 : 576,
    sampleRate,
    sideInfo: mpeg1 ? (mono ? 17 : 32) : mono ? 9 : 17,
  };
}

/** Where the first frame starts (after an ID3v2 tag). */
function audioStart(bytes) {
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
    return 10 + size + (bytes[5] & 0x10 ? 10 : 0);
  }
  return 0;
}

/** Every frame's offset and header, in order. */
function frames(bytes) {
  const list = [];
  let offset = audioStart(bytes);
  // Skip any junk before the first frame.
  while (offset < bytes.length && !frameAt(bytes, offset)) offset++;
  for (let frame = frameAt(bytes, offset); frame; frame = frameAt(bytes, offset)) {
    list.push({ offset, ...frame });
    offset += frame.length;
  }
  return list;
}

/** How long the clip plays, in milliseconds (0 when it can't be read). */
export function mp3DurationMs(audioBase64) {
  const list = frames(bytesFromBase64(audioBase64));
  if (!list.length) return 0;
  const samples = list.reduce((sum, frame) => sum + frame.samples, 0);
  return Math.round((samples / list[0].sampleRate) * 1000);
}

/**
 * The clip with `ms` of silence added to the end. Silent frames copy the
 * first frame's header (no CRC, no padding byte) and leave the side info
 * zero, which decodes as silence. A Xing/Info header's frame and byte counts
 * are updated to match. Returns the clip unchanged when it can't be parsed.
 * @param {string} audioBase64
 * @param {number} [ms]
 */
export function padMp3(audioBase64, ms = 500) {
  const bytes = bytesFromBase64(audioBase64);
  const list = frames(bytes);
  if (!list.length) return audioBase64;
  const first = list[0];
  const end = list[list.length - 1].offset + list[list.length - 1].length;

  const header = [first.header[0], first.header[1] | 1, first.header[2] & ~2, first.header[3]];
  const silent = frameAt(Uint8Array.from(header), 0);
  const count = Math.ceil((ms / 1000) * (silent.sampleRate / silent.samples));
  const frame = new Uint8Array(silent.length);
  frame.set(header);

  const out = new Uint8Array(bytes.length + count * frame.length);
  out.set(bytes.subarray(0, end));
  for (let i = 0; i < count; i++) out.set(frame, end + i * frame.length);
  out.set(bytes.subarray(end), end + count * frame.length); // e.g. an ID3v1 tag

  // Xing/Info header (VBR or LAME): frames and bytes it declares.
  const tagAt = first.offset + 4 + first.sideInfo;
  const tag = String.fromCharCode(...out.subarray(tagAt, tagAt + 4));
  if (tag === "Xing" || tag === "Info") {
    const view = new DataView(out.buffer);
    const flags = view.getUint32(tagAt + 4);
    let field = tagAt + 8;
    if (flags & 1) {
      view.setUint32(field, view.getUint32(field) + count);
      field += 4;
    }
    if (flags & 2) view.setUint32(field, view.getUint32(field) + count * frame.length);
  }
  return base64FromBytes(out);
}
