// VoiceWave has no public API, so the extension sends the same requests
// VoiceWave's own page sends, from inside a logged-in VoiceWave tab (see
// voicewave.js). What those requests look like is described here rather
// than hard-coded, and is editable on the Options page. Fill these in from
// a DevTools capture of one generation (README, "Capturing VoiceWave's
// requests").
//
// Templates may use these placeholders:
//   {{text}}  {{voice}}  {{speed}}     the clip being made
//   {{jobId}}                          from the generate response (polling only)
//   {{localStorage.KEY}}  {{sessionStorage.KEY}}  {{cookie.NAME}}  {{meta.NAME}}
//                                      read from the VoiceWave page, e.g. an
//                                      auth token or CSRF token
// In a JSON body, values are JSON-escaped, so write "text": "{{text}}".
//
// Paths such as "data.audio_url" pick a value out of a JSON response.

const SETTINGS_KEY = "voicewaveSettings";
const VOICES_KEY = "voicewaveBookVoices";

export const DEFAULT_SETTINGS = {
  // The audio manager page (this repository on GitHub Pages). Clips are sent
  // to it, and it commits them to the book repository's audio branch.
  managerUrl: "https://availabooks.github.io/audio-manager/",

  // The VoiceWave app's origin (the tab the user is logged in to).
  origin: "https://space.voicewave.ai",

  // Captured from VoiceWave's page (2026-11-14); emotion changed from
  // "serious" to "confident" (2026-11-17) to avoid breaths before clips.
  // It's a Laravel app: the
  // x-xsrf-token header is the XSRF-TOKEN cookie, URL-decoded.
  generate: {
    method: "POST",
    url: "https://space.voicewave.ai/tts",
    headers:
      '{\n  "Accept": "*/*, audio/mp3, audio/wav, application/json",\n  "Content-Type": "application/json",\n  "X-Requested-With": "XMLHttpRequest",\n  "X-XSRF-TOKEN": "{{cookie.XSRF-TOKEN}}"\n}',
    body:
      '{\n  "text": "{{text}}",\n  "voice": "{{voice}}",\n  "language": "en",\n  "speed": {{speed}},\n  "effect": "normal",\n  "supports_async": true,\n  "emotion": "confident"\n}',
    // Where the clip is in the generate response:
    //   "audio"     the response body is the audio itself
    //   "url"       JSON; audioUrlPath points at the clip's URL
    //   "poll"      JSON; jobIdPath points at a job id to poll
    // VoiceWave answers the POST with the MP3 itself, or for long text with
    // an async job that is then found through `poll` below.
    responseMode: "audio",
    audioUrlPath: "",
    jobIdPath: "",
  },

  // Long text comes back as {"async":true,"job_uuid":"…"} instead of audio.
  // Like VoiceWave's own page, the extension then polls the history until
  // an entry with that uuid has a public_url (see voicewave.js,
  // waitForHistoryClip).
  poll: {
    url: "https://space.voicewave.ai/tts/history?page=1&per_page=20",
    headers:
      '{\n  "Accept": "application/json",\n  "X-Requested-With": "XMLHttpRequest",\n  "X-XSRF-TOKEN": "{{cookie.XSRF-TOKEN}}"\n}',
    intervalMs: 3000,
    // Poll until audioUrlPath has a value, or failedPath has one. For
    // history entries, blank means "public_url".
    audioUrlPath: "",
    failedPath: "",
  },

  // Blank listPath/idField/nameField are worked out from the response (see
  // voicewave.js's listVoices); VoiceWave's ids look like
  // "relaxed_fisherman_storyteller".
  voices: {
    url: "https://space.voicewave.ai/voices",
    headers:
      '{\n  "Accept": "application/json",\n  "X-Requested-With": "XMLHttpRequest",\n  "X-XSRF-TOKEN": "{{cookie.XSRF-TOKEN}}"\n}',
    listPath: "", // path to the array in the response; blank = find it
    idField: "", // blank = the field holding snake_case ids
    nameField: "", // blank = name, display_name, title or label
  },

  speed: 1,
  delayMs: 3000,
  timeoutMs: 300000, // long paragraphs are made in the background and take a while
};

function mergeSettings(stored) {
  const merged = { ...DEFAULT_SETTINGS, ...(stored || {}) };
  for (const key of ["generate", "poll", "voices"]) {
    merged[key] = { ...DEFAULT_SETTINGS[key], ...(stored?.[key] || {}) };
  }
  return merged;
}

export async function getSettings() {
  const { [SETTINGS_KEY]: stored } = await chrome.storage.sync.get(SETTINGS_KEY);
  return mergeSettings(stored);
}

export async function setSettings(next) {
  const merged = mergeSettings(next);
  await chrome.storage.sync.set({ [SETTINGS_KEY]: merged });
  return merged;
}

/**
 * The heading and body voices chosen for one book (keyed by its audio slug).
 * @param {string} audioSlug
 * @returns {Promise<{ heading: string, body: string }>}
 */
export async function getBookVoices(audioSlug) {
  const { [VOICES_KEY]: all } = await chrome.storage.local.get(VOICES_KEY);
  return { heading: "", body: "", ...(all?.[audioSlug] || {}) };
}

export async function setBookVoices(audioSlug, voices) {
  const { [VOICES_KEY]: all } = await chrome.storage.local.get(VOICES_KEY);
  const next = { ...(all || {}), [audioSlug]: { heading: voices.heading || "", body: voices.body || "" } };
  await chrome.storage.local.set({ [VOICES_KEY]: next });
  return next[audioSlug];
}
