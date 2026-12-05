// The pronunciation list ("&c" → "et cetera"). Each book keeps its own in
// its repository's audio branch as pronunciations.json, read and written
// through the audio manager page (manager.js). Each clip's text is rewritten
// with it just before it goes to VoiceWave; the clip's id still comes from
// the page's text, so nothing here changes which file a clip is saved as.
//
// A book with no list yet starts from the one the old app.availabooks.org
// service kept for every book; the first save stores it in the branch.

import { managerCall } from "./manager.js";

const FILE = "pronunciations.json";
const LEGACY_ORIGIN = "https://app.availabooks.org";
const MAX_ENTRIES = 2000;

// A run picks up a list saved in the meantime within this long.
const MAX_AGE_MS = 60 * 1000;

const cache = new Map(); // repo -> { entries, fetchedAt }

async function legacyList(audioSlug) {
  try {
    const response = await fetch(`${LEGACY_ORIGIN}/audio/${encodeURIComponent(audioSlug)}/pronunciations`, { cache: "no-store" });
    if (!response.ok) return null;
    const list = await response.json();
    return Array.isArray(list?.entries) && list.entries.length ? list : null;
  } catch {
    return null;
  }
}

/**
 * The list as saved, with its version (blob sha) for the next save.
 * @param {string} repo
 * @param {string} audioSlug
 * @returns {Promise<{ entries: { written: string, spoken: string }[], version: string | null, updatedAt: string | null, carriedOver?: string }>}
 */
export async function fetchPronunciations(repo, audioSlug) {
  const { data, version } = await managerCall("readJson", { repo, name: FILE });
  let list = { entries: data?.entries || [], version, updatedAt: data?.updatedAt || null };
  if (!version) {
    const legacy = await legacyList(audioSlug);
    if (legacy) list = { entries: legacy.entries, version: null, updatedAt: null, carriedOver: "app.availabooks.org" };
  }
  cache.set(repo, { entries: list.entries, fetchedAt: Date.now() });
  return list;
}

/**
 * The list's entries for narrating, reloaded when older than a minute. If it
 * can't be reloaded, the last copy is used rather than stopping the run.
 */
export async function currentPronunciations(repo, audioSlug) {
  const cached = cache.get(repo);
  if (cached && Date.now() - cached.fetchedAt < MAX_AGE_MS) return cached.entries;
  try {
    return (await fetchPronunciations(repo, audioSlug)).entries;
  } catch (err) {
    if (cached) return cached.entries;
    throw err;
  }
}

function validate(entries) {
  if (entries.length > MAX_ENTRIES) return `The list is limited to ${MAX_ENTRIES.toLocaleString()} rows.`;
  const seen = new Set();
  for (const entry of entries) {
    if (!entry.written || !entry.spoken) return "Every row needs both the written form and how to say it.";
    if (entry.written.length > 100 || entry.spoken.length > 300) return "A row is too long (100 characters written, 300 spoken).";
    if (seen.has(entry.written)) return `"${entry.written}" is listed twice.`;
    seen.add(entry.written);
  }
  return null;
}

/**
 * Saves the whole list. Returns { ok, entries, version, updatedAt }, or
 * { ok: false, error, conflict? } where a conflict carries the list someone
 * else saved in the meantime.
 * @param {string} repo
 * @param {{ written: string, spoken: string }[]} entries
 * @param {string | null} version - The version the edits started from.
 */
export async function savePronunciations(repo, entries, version) {
  const problem = validate(entries);
  if (problem) return { ok: false, error: problem };
  const data = { entries, updatedAt: new Date().toISOString() };
  let result;
  try {
    result = await managerCall("writeJson", { repo, name: FILE, data, version: version || null });
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (result.ok) {
    cache.set(repo, { entries, fetchedAt: Date.now() });
    return { ok: true, entries, version: result.version, updatedAt: data.updatedAt };
  }
  const theirs = result.conflict.data || {};
  return {
    ok: false,
    conflict: { entries: theirs.entries || [], version: result.conflict.version, updatedAt: theirs.updatedAt || null },
    error: "Someone else saved the list since you loaded it.",
  };
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Rewrites text with the list: each `written` form becomes its `spoken`
 * form. Matching is exact (case included), longest form first, and a form
 * that starts or ends with a letter or digit isn't matched inside a longer
 * word, so "&c" changes in "bread, &c." but not in "&co".
 * @param {string} text
 * @param {{ written: string, spoken: string }[]} entries
 */
export function applyPronunciations(text, entries) {
  const usable = (entries || []).filter((entry) => entry && entry.written && entry.spoken);
  if (usable.length === 0) return text;
  const spokenFor = new Map(usable.map((entry) => [entry.written, entry.spoken]));
  const alternatives = [...spokenFor.keys()]
    .sort((a, b) => b.length - a.length)
    .map((written) => {
      const before = WORD_CHAR.test(written[0]) ? "(?<![\\p{L}\\p{N}])" : "";
      const after = WORD_CHAR.test(written[written.length - 1]) ? "(?![\\p{L}\\p{N}])" : "";
      return `${before}${escapeRegExp(written)}${after}`;
    });
  return String(text).replace(new RegExp(alternatives.join("|"), "gu"), (match) => spokenFor.get(match) ?? match);
}
