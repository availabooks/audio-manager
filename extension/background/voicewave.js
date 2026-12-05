// Talks to VoiceWave by sending the same requests its own page sends, from
// inside an open, logged-in VoiceWave tab (chrome.scripting.executeScript,
// MAIN world). That way the user's session cookies go along and we never
// store a password or token. What the requests look like comes from
// settings.js (filled in from a DevTools capture).

import { getSettings, DEFAULT_SETTINGS } from "./settings.js";
import { toMp3, base64FromBytes, padMp3, mp3DurationMs } from "./audio.js";
import { applyPronunciations } from "./pronunciations.js";

/** An error that won't go away by retrying the next clip (e.g. logged out). */
export class FatalError extends Error {
  constructor(message) {
    super(message);
    this.fatal = true;
  }
}

const RETRY_DELAYS_MS = [5000, 15000, 45000];

/**
 * Runs inside the VoiceWave tab — must be self-contained. Fills in the
 * request's placeholders (including ones read from the page itself, such as
 * a token in localStorage) and sends it. Never rejects.
 * @param {{ method: string, url: string, headers: string, body: string | null, expect: "json" | "audio" }} spec
 * @param {Record<string, string>} vars - text, voice, speed, jobId.
 */
function pageRequest(spec, vars) {
  return (async () => {
    function lookup(name) {
      const dot = name.indexOf(".");
      const source = dot < 0 ? name : name.slice(0, dot);
      const key = dot < 0 ? "" : name.slice(dot + 1);
      switch (source) {
        case "localStorage":
          return localStorage.getItem(key) ?? "";
        case "sessionStorage":
          return sessionStorage.getItem(key) ?? "";
        case "cookie": {
          const match = document.cookie.split("; ").find((part) => part.startsWith(`${key}=`));
          return match ? decodeURIComponent(match.slice(key.length + 1)) : "";
        }
        case "meta":
          return document.querySelector(`meta[name="${key}"]`)?.getAttribute("content") ?? "";
        default:
          return vars[name] ?? "";
      }
    }
    function fill(template, escape) {
      return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_match, name) => escape(String(lookup(name))));
    }
    const jsonEscape = (value) => JSON.stringify(value).slice(1, -1);

    try {
      const url = fill(spec.url, encodeURIComponent);
      const headers = spec.headers ? JSON.parse(fill(spec.headers, jsonEscape)) : {};
      const contentType = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1] || "";
      let body;
      if (spec.body != null && spec.method !== "GET") {
        body = fill(spec.body, /x-www-form-urlencoded/i.test(contentType) ? encodeURIComponent : jsonEscape);
      }

      const response = await fetch(url, { method: spec.method, headers, body, credentials: "include" });
      // An "audio" request can still answer with JSON (an error, or a job
      // when the server decides to work asynchronously), so trust the
      // content type over what we expected.
      const isJson = /json/i.test(response.headers.get("content-type") || "");
      if (spec.expect === "audio" && response.ok && !isJson) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return { status: response.status, audioBase64: btoa(binary), contentType: response.headers.get("content-type") };
      }
      const text = await response.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // not JSON
      }
      return { status: response.status, json, text: text.slice(0, 300) };
    } catch (err) {
      return { networkError: err && err.message ? err.message : String(err) };
    }
  })();
}

/**
 * A value inside parsed JSON by a dotted path ("data.items.0.url"); the
 * whole value when the path is empty.
 */
function getPath(value, path) {
  if (!path) return value;
  return path.split(".").reduce((current, key) => (current == null ? undefined : current[key]), value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * An open tab on VoiceWave's origin: `preferredTabId` when it still is one,
 * else any. Throws when none is open.
 * @param {string} origin
 * @param {number | null} [preferredTabId]
 */
export async function findVoicewaveTab(origin, preferredTabId) {
  const tabs = await chrome.tabs.query({ url: `${origin}/*` });
  const preferred = tabs.find((tab) => tab.id === preferredTabId);
  const tab = preferred || tabs[0];
  if (!tab) {
    throw new FatalError(`Open ${origin} in a tab and log in. Clips are made through that tab.`);
  }
  return tab.id;
}

/**
 * Sends one request through the VoiceWave tab, retrying rate limits and
 * server errors. Returns the page's { status, json | audioBase64 } result.
 */
async function send(tabId, spec, vars, { retry = true } = {}) {
  const retryDelays = retry ? RETRY_DELAYS_MS : [];
  for (let attempt = 0; ; attempt++) {
    let result;
    try {
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: pageRequest,
        args: [spec, vars],
      });
      result = injection?.result;
    } catch (err) {
      throw new FatalError(`Couldn't run in the VoiceWave tab (${err.message}). Reload it, or grant access on the Options page.`);
    }
    if (!result) {
      throw new Error("The VoiceWave tab returned no result. Was it reloaded mid-request?");
    }

    const retryable = result.networkError || result.status === 429 || result.status >= 500;
    if (retryable && attempt < retryDelays.length) {
      await sleep(retryDelays[attempt]);
      continue;
    }
    if (result.networkError) {
      throw new Error(`Request to VoiceWave failed: ${result.networkError}`);
    }
    if (result.status === 401 || result.status === 403) {
      throw new FatalError("VoiceWave says this tab isn't logged in (HTTP " + result.status + "). Log in there, then Start again.");
    }
    if (result.status < 200 || result.status >= 300) {
      const detail = result.json?.message || result.json?.error || result.text || "";
      throw new Error(`VoiceWave returned HTTP ${result.status}${detail ? `: ${detail}` : ""}`);
    }
    return result;
  }
}

/** The clip's bytes as base64, from VoiceWave's page first (cookies), else from here (no CORS). */
async function downloadAudio(tabId, audioUrl) {
  try {
    const result = await send(
      tabId,
      { method: "GET", url: audioUrl, headers: "", body: null, expect: "audio" },
      {},
      { retry: false },
    );
    if (result.audioBase64) return toMp3(result.audioBase64, result.contentType);
  } catch {
    // e.g. the clip is on a CDN without CORS, or a 403 from a signed CDN
    // URL (not a VoiceWave logout) — try from the extension below.
  }
  const response = await fetch(audioUrl);
  if (!response.ok) {
    throw new Error(`Couldn't download the clip from ${audioUrl} (HTTP ${response.status}). Grant access to its host on the Options page.`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return toMp3(base64FromBytes(bytes), response.headers.get("content-type"));
}

/**
 * Makes one clip and returns its MP3 bytes as base64, ready for uploadClip.
 * @param {number} tabId - The VoiceWave tab.
 * @param {string} text
 * @param {string} voice - VoiceWave voice id.
 * @param {{ midParagraph?: boolean, pronunciations?: { written: string, spoken: string }[], speed?: number | null }} [options] -
 *   midParagraph: another part of the same paragraph follows, so the pause
 *   after it is a sentence's, not a paragraph's. pronunciations: the shared
 *   list (pronunciations.js), applied to the text first. speed: the book's
 *   own speed (bookNarration.js); the Options page's when not set.
 */
export async function generateClip(tabId, text, voice, { midParagraph = false, pronunciations = [], speed = null } = {}) {
  const spoken = speakable(applyPronunciations(text, pronunciations));
  const settings = { ...(await getSettings()) };
  if (speed) settings.speed = speed;
  // A clip far shorter than its text was cut off by VoiceWave; one more try.
  for (let attempt = 0; ; attempt++) {
    const clip = await requestClip(tabId, spoken, voice, settings);
    const words = spoken.split(/\s+/).filter(Boolean).length;
    const seconds = mp3DurationMs(clip) / 1000;
    const tooShort = seconds > 0 && words >= 6 && words / seconds > MAX_WORDS_PER_SECOND * Number(settings.speed || 1);
    if (!tooShort) return padMp3(clip, midParagraph ? MID_PARAGRAPH_SILENCE_MS : END_SILENCE_MS);
    if (attempt >= 1) {
      throw new Error(`VoiceWave's clip looks cut off (${seconds.toFixed(1)} s for ${words} words).`);
    }
  }
}

// Faster than anyone reads aloud, so a clip this short is missing words.
const MAX_WORDS_PER_SECOND = 5;
// Silence added after the last word, so players don't clip it.
const END_SILENCE_MS = 500;
// After one part of a long paragraph (html.js's .audio-chunk) when another
// part follows: still enough that the last word isn't clipped, but no longer
// than a pause between sentences.
const MID_PARAGRAPH_SILENCE_MS = 250;

/**
 * The text as sent to VoiceWave: ending in punctuation, because TTS voices
 * tend to swallow the last word of a heading or label that has none. The
 * clip's id comes from the page's text, so this doesn't change which file
 * the clip is saved as.
 */
export function speakable(text) {
  const trimmed = yearsAsWords(String(text).trim());
  return /[.!?…:;]["'”’)\]]*$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

const ONES = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/** 1–99 in words ("seventy-six"). */
function twoDigits(n) {
  if (n < 20) return ONES[n];
  return TENS[Math.floor(n / 10)] + (n % 10 ? `-${ONES[n % 10]}` : "");
}

/** A decade word: "seventy" → "seventies", "twenty" → "twenties". */
function plural(word) {
  return word.endsWith("y") ? `${word.slice(0, -1)}ies` : `${word}s`;
}

/**
 * Four-digit numbers from 1000 to 2099 that read as years, written the way
 * they're said: 1776 → "seventeen seventy-six", 1805 → "eighteen oh five",
 * 1800 → "eighteen hundred", 2004 → "two thousand four", 1770s →
 * "seventeen seventies". Numbers that are amounts are left alone: with a
 * currency sign, comma, decimal point, percent sign or more digits next to
 * them.
 */
export function yearsAsWords(text) {
  // Ranges: 1776-1783 / 1776–83 → "1776 to 1783" / "1776 to 83".
  text = text.replace(/(?<![\d$£€.,])((?:1\d|20)\d\d)\s?[-–]\s?(\d\d(?:\d\d)?)(?![\d%])/g, "$1 to $2");
  return text.replace(/(?<![\d$£€.,])(1\d|20)(\d\d)(s|’s|'s)?(?![\d%]|[.,]\d)/g, (match, century, rest, suffix) => {
    const high = Number(century);
    const low = Number(rest);
    let words;
    if (high === 20 && low < 10) {
      words = low ? `two thousand ${ONES[low]}` : "two thousand";
    } else if (high === 10 && low === 0) {
      words = "one thousand";
    } else if (low === 0) {
      words = `${twoDigits(high)} hundred`;
    } else if (low < 10) {
      words = `${twoDigits(high)} oh ${ONES[low]}`;
    } else {
      words = `${twoDigits(high)} ${twoDigits(low)}`;
    }
    if (!suffix) return words;
    // Decades and centuries: 1770s, 1800s.
    if (low % 10 === 0 && !(high === 20 && low === 0)) {
      return low === 0 ? `${twoDigits(high)} hundreds` : `${twoDigits(high)} ${plural(TENS[low / 10])}`;
    }
    return words + suffix;
  });
}

async function requestClip(tabId, text, voice, settings) {
  const { generate, poll } = settings;
  if (!generate.url) {
    throw new FatalError("VoiceWave's generate request isn't set up yet. Fill it in on the Options page.");
  }
  const vars = { text, voice, speed: String(settings.speed) };
  const deadline = Date.now() + settings.timeoutMs;

  const expect = generate.responseMode === "audio" ? "audio" : "json";
  const first = await send(tabId, { ...generate, expect }, vars);
  if (generate.responseMode === "audio") {
    // Long text: VoiceWave answers {"async":true,"job_uuid":"…"} and finishes
    // the clip in the background; it then shows up in /tts/history.
    if (!first.audioBase64 && first.json?.async && first.json.job_uuid) {
      return waitForHistoryClip(tabId, settings, String(first.json.job_uuid), text, voice, deadline);
    }
    if (!first.audioBase64) {
      throw new Error(`VoiceWave sent back data instead of audio: ${first.text || "(empty)"}`);
    }
    return toMp3(first.audioBase64, first.contentType);
  }

  if (generate.responseMode === "url") {
    const audioUrl = getPath(first.json, generate.audioUrlPath);
    if (!audioUrl) {
      throw new Error(`No clip URL at "${generate.audioUrlPath}" in VoiceWave's response.`);
    }
    return downloadAudio(tabId, String(audioUrl));
  }

  const jobId = getPath(first.json, generate.jobIdPath);
  if (jobId == null || jobId === "") {
    throw new Error(`No job id at "${generate.jobIdPath}" in VoiceWave's response.`);
  }
  for (;;) {
    if (Date.now() > deadline) {
      throw new Error(`VoiceWave didn't finish within ${Math.round(settings.timeoutMs / 1000)} s.`);
    }
    await sleep(poll.intervalMs);
    const status = await send(tabId, { method: "GET", url: poll.url, headers: poll.headers, body: null, expect: "json" }, {
      ...vars,
      jobId: String(jobId),
    });
    if (poll.failedPath && getPath(status.json, poll.failedPath)) {
      throw new Error(`VoiceWave reported the clip failed: ${JSON.stringify(getPath(status.json, poll.failedPath))}`);
    }
    const audioUrl = getPath(status.json, poll.audioUrlPath);
    if (audioUrl) {
      return downloadAudio(tabId, String(audioUrl));
    }
  }
}

/**
 * Polls VoiceWave's history (poll.url, as its own page does) until the job's
 * clip is listed with a public_url, then downloads it. Entries are matched by
 * uuid; failing that, by the same text and voice (the newest such entry).
 */
async function waitForHistoryClip(tabId, settings, jobUuid, text, voice, deadline) {
  // Settings saved on the Options page before polling had a default keep a
  // blank URL, so fall back to the default.
  const poll = { ...settings.poll, url: settings.poll.url || DEFAULT_SETTINGS.poll.url };
  for (;;) {
    if (Date.now() > deadline) {
      throw new Error(`VoiceWave didn't finish this clip within ${Math.round(settings.timeoutMs / 1000)} s (job ${jobUuid}).`);
    }
    await sleep(Math.max(1000, Number(poll.intervalMs) || 3000));
    const result = await send(tabId, { method: "GET", url: poll.url, headers: poll.headers, body: null, expect: "json" }, { jobId: jobUuid });
    const entries = largestObjectArray(result.json) || [];
    const entry =
      entries.find((item) => item.uuid === jobUuid || item.job_uuid === jobUuid) ||
      entries.find((item) => item.text?.trim() === text.trim() && item.voice === voice && item.public_url);
    if (poll.failedPath && entry && getPath(entry, poll.failedPath)) {
      throw new Error(`VoiceWave reported the clip failed: ${JSON.stringify(getPath(entry, poll.failedPath))}`);
    }
    const audioUrl = entry && getPath(entry, poll.audioUrlPath || "public_url");
    if (audioUrl) return downloadAudio(tabId, String(audioUrl));
  }
}

/**
 * VoiceWave's voices for the pickers, or [] when no voice-list request is set up.
 * @param {number} tabId
 * @returns {Promise<{ id: string, name: string }[]>}
 */
export async function listVoices(tabId) {
  const { voices } = await getSettings();
  if (!voices.url) return [];
  const result = await send(tabId, { method: "GET", url: voices.url, headers: voices.headers, body: null, expect: "json" }, {});
  const sample = (result.text || "").slice(0, 200);
  const list = voices.listPath ? getPath(result.json, voices.listPath) : largestObjectArray(result.json);
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`Couldn't find the voice list in VoiceWave's response. Set "Path to the list" on the Options page. It starts: ${sample}`);
  }
  const idField = voices.idField || guessIdField(list);
  const nameField = voices.nameField || ["name", "display_name", "title", "label"].find((key) => typeof list[0][key] === "string");
  if (!idField) {
    throw new Error(`Couldn't tell which field is the voice id. Set "Voice id field" on the Options page. A voice looks like: ${JSON.stringify(list[0]).slice(0, 200)}`);
  }

  const seen = new Set();
  return list
    .map((voice) => ({
      id: String(getPath(voice, idField) ?? ""),
      name: nameField ? String(getPath(voice, nameField) ?? "") : "",
    }))
    .filter((voice) => voice.id && !seen.has(voice.id) && seen.add(voice.id))
    .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
}

/**
 * The longest array of objects anywhere in a JSON value (depth-first). A
 * voice list may be the whole response or sit under a key, or be grouped
 * (e.g. by language), in which case the groups' arrays are joined.
 */
function largestObjectArray(value) {
  let best = null;
  const groups = [];
  (function walk(node) {
    if (Array.isArray(node)) {
      if (node.length && node.every((entry) => entry && typeof entry === "object" && !Array.isArray(entry))) {
        groups.push(node);
        if (!best || node.length > best.length) best = node;
      }
      node.forEach(walk);
    } else if (node && typeof node === "object") {
      Object.values(node).forEach(walk);
    }
  })(value);
  // Several same-shaped arrays (groups) → all of them; otherwise the largest.
  const sameShape = groups.filter((group) => best && Object.keys(group[0]).join() === Object.keys(best[0]).join());
  return sameShape.length > 1 ? sameShape.flat() : best;
}

/** The field whose values look like VoiceWave voice ids ("relaxed_fisherman_storyteller"). */
function guessIdField(list) {
  const looksLikeId = (value) => typeof value === "string" && /^[a-z0-9]+(?:[_-][a-z0-9]+)+$/.test(value);
  const keys = Object.keys(list[0]);
  const sample = list.slice(0, 50);
  const scored = keys
    .map((key) => ({ key, score: sample.filter((voice) => looksLikeId(voice[key])).length }))
    .filter(({ score }) => score >= sample.length * 0.8)
    .sort((a, b) => b.score - a.score || preference(a.key) - preference(b.key));
  return scored[0]?.key || (keys.includes("id") ? "id" : null);
}

function preference(key) {
  const order = ["voice", "voice_id", "slug", "key", "code", "id"];
  const index = order.indexOf(key);
  return index < 0 ? order.length : index;
}
