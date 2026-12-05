// One book's narration choices (voices, speed, notes), kept in the book
// repository's audio branch as narration.json, so everyone narrating the
// book uses the same ones. Read and written through the audio manager page
// (manager.js), which holds the GitHub sign-in; `version` is the file's blob
// sha, so a save never overwrites someone else's change.
//
// A book with no narration.json yet is offered, in order: what the old
// app.availabooks.org service had saved for it, then the voices this browser
// picked for it earlier (settings.js's getBookVoices). The next save stores
// them in the branch.

import { managerCall } from "./manager.js";
import { getBookVoices, setBookVoices } from "./settings.js";

const FILE = "narration.json";
const LEGACY_ORIGIN = "https://app.availabooks.org";

// A run picks up choices saved in the meantime within this long.
const MAX_AGE_MS = 60 * 1000;

const cache = new Map(); // repo -> { narration, fetchedAt }

/**
 * @typedef {{ voices: { heading: string, body: string }, speed: number | null, notes: string,
 *   updatedAt: string | null, version: string | null, carriedOver?: string }} BookNarration
 * carriedOver: nothing is saved in the branch yet; says where these came from.
 */

function normalize(data) {
  return {
    voices: { heading: data?.voices?.heading || "", body: data?.voices?.body || "" },
    speed: typeof data?.speed === "number" ? data.speed : null,
    notes: data?.notes || "",
    updatedAt: data?.updatedAt || null,
  };
}

async function legacyNarration(audioSlug) {
  try {
    const response = await fetch(`${LEGACY_ORIGIN}/audio/${encodeURIComponent(audioSlug)}/narration`, { cache: "no-store" });
    if (!response.ok) return null;
    const data = await response.json();
    return data?.version ? data : null;
  } catch {
    return null;
  }
}

/**
 * The book's saved choices.
 * @param {string} repo - owner/repo.
 * @param {string} audioSlug - For carrying over the old service's choices.
 * @returns {Promise<BookNarration>}
 */
export async function fetchBookNarration(repo, audioSlug) {
  const { data, version } = await managerCall("readJson", { repo, name: FILE });
  let narration = { ...normalize(data), version };
  if (!version) {
    const legacy = await legacyNarration(audioSlug);
    if (legacy) {
      narration = { ...normalize(legacy), version: null, carriedOver: "app.availabooks.org" };
    } else {
      const local = await getBookVoices(audioSlug);
      if (local.heading || local.body) narration = { ...narration, voices: local, carriedOver: "this browser" };
    }
  }
  cache.set(repo, { narration, fetchedAt: Date.now() });
  return narration;
}

/**
 * The choices for narrating, reloaded when older than a minute. If they
 * can't be reloaded, the last copy is used rather than stopping the run.
 */
export async function currentBookNarration(repo, audioSlug) {
  const cached = cache.get(repo);
  if (cached && Date.now() - cached.fetchedAt < MAX_AGE_MS) return cached.narration;
  try {
    return await fetchBookNarration(repo, audioSlug);
  } catch (err) {
    if (cached) return cached.narration;
    throw err;
  }
}

/**
 * Saves the book's choices. Returns { ok, narration } or
 * { ok: false, error, conflict? }, where a conflict carries the choices
 * someone else saved in the meantime.
 * @param {string} repo
 * @param {string} audioSlug
 * @param {{ voices: { heading: string, body: string }, speed: number | null, notes: string }} choices
 * @param {string | null} version - The version the edits started from.
 */
export async function saveBookNarration(repo, audioSlug, choices, version) {
  if (choices.speed !== null && !(choices.speed >= 0.5 && choices.speed <= 2)) {
    return { ok: false, error: "Speed must be a number from 0.5 to 2, or blank for the default." };
  }
  const data = { ...normalize(choices), updatedAt: new Date().toISOString() };
  let result;
  try {
    result = await managerCall("writeJson", { repo, name: FILE, data, version: version || null });
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (result.ok) {
    const narration = { ...data, version: result.version };
    cache.set(repo, { narration, fetchedAt: Date.now() });
    // This browser's copy follows, so it never offers older voices again.
    await setBookVoices(audioSlug, narration.voices);
    return { ok: true, narration };
  }
  const narration = { ...normalize(result.conflict.data), version: result.conflict.version };
  cache.set(repo, { narration, fetchedAt: Date.now() });
  return { ok: false, conflict: narration, error: "Someone else changed this book's narration settings since you loaded them." };
}
