import { getJob, setJob, setLoadProgress } from "./state.js";
import { generateClip, listVoices, findVoicewaveTab } from "./voicewave.js";
import { managerCall, openManager, findManagerTab } from "./manager.js";
import { mp3DurationMs } from "./audio.js";
import { getSettings } from "./settings.js";
import { currentBookNarration, fetchBookNarration, saveBookNarration } from "./bookNarration.js";
import { currentPronunciations, fetchPronunciations, savePronunciations } from "./pronunciations.js";

// The side panel stays open while switching between the book's beta, the
// VoiceWave tab and the audio manager; a popup would close each time.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((err) => {
  console.error("Could not set side panel behavior:", err);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err.message }));
  return true;
});

async function handleMessage(message) {
  switch (message?.type) {
    case "LOAD_BOOK":
      return loadBook();
    case "LOAD_BOOK_FROM_MANAGER":
      return loadBookFromManager(message.repository, message.url);
    case "SET_REPOSITORY":
      return setRepository(message.repository);
    case "MANAGER_STATUS":
      return managerStatus();
    case "OPEN_MANAGER":
      await openManager();
      return { ok: true };
    case "GET_STATE":
      return getState();
    case "START":
      return startProcessing();
    case "PAUSE":
      return updateJob((job) => ({ ...job, running: false }));
    case "RETRY_FAILED":
      return updateItems((item) => (item.status === "failed" && item.selected ? { ...item, status: "pending", error: null } : item));
    case "SET_ITEM_SELECTED":
      return updateItems((item, chapterIndex) =>
        chapterIndex === message.chapterIndex && item.id === message.id ? { ...item, selected: Boolean(message.selected) } : item,
      );
    case "SET_CHAPTER_SELECTED":
      return updateItems((item, chapterIndex) =>
        chapterIndex === message.chapterIndex ? { ...item, selected: Boolean(message.selected) } : item,
      );
    case "SELECT":
      if (message.which === "phrase" && !normalizeForSearch(message.phrase || "")) {
        return { ok: false, error: "Type a word or phrase to look for." };
      }
      return updateItems((item) => ({ ...item, selected: selectionRule(message.which, message.phrase)(item) }));
    case "SAVE_NARRATION":
      return saveNarration(message.choices, message.version);
    case "LIST_VOICES":
      return voiceList();
    case "PREVIEW_VOICE":
      return previewVoice(message.voice, message.text, message.pronunciations);
    case "GET_PRONUNCIATIONS":
      return getPronunciations();
    case "SAVE_PRONUNCIATIONS":
      return savePronunciationList(message.entries, message.version);
    default:
      return { ok: false, error: `Unknown message type: ${message?.type}` };
  }
}

/**
 * Text as compared by the phrase search: lowercase, curly quotes made
 * straight, and runs of spaces as one, so "&C" finds "&c" and "don't" finds
 * "don’t".
 * @param {string} text
 */
export function normalizeForSearch(text) {
  return String(text).toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
}

/**
 * @param {string} which - missing, all, none, heading, body or phrase.
 * @param {string} [phrase] - For "phrase": clips whose text contains it.
 */
function selectionRule(which, phrase) {
  switch (which) {
    case "phrase": {
      const needle = normalizeForSearch(phrase || "");
      return (item) => Boolean(item.text) && normalizeForSearch(item.text).includes(needle);
    }
    case "missing":
      return (item) => !item.hasExistingAudio && item.status !== "done";
    case "all":
      return () => true;
    case "none":
      return () => false;
    case "heading":
    case "body":
      return (item) => item.role === which;
    default:
      throw new Error(`Unknown selection: ${which}`);
  }
}

// ---------------------------------------------------------------------------
// Job updates. Every change goes through one queue so the run loop's status
// writes and the panel's selection changes never overwrite each other.
// ---------------------------------------------------------------------------

let updateQueue = Promise.resolve();

/**
 * @param {(job: any) => any} change - Returns the new job.
 */
function updateJob(change) {
  const run = updateQueue.then(async () => {
    const job = await getJob();
    if (!job) {
      return { ok: false, error: "Load a book first." };
    }
    const updated = change(job);
    await setJob(updated);
    return { ok: true, job: updated };
  });
  updateQueue = run.catch(() => {});
  return run;
}

/**
 * @param {(item: any, chapterIndex: number) => any} change
 */
function updateItems(change) {
  return updateJob((job) => ({
    ...job,
    chapters: job.chapters.map((chapter, chapterIndex) => ({
      ...chapter,
      items: chapter.items.map((item) => change(item, chapterIndex)),
    })),
  }));
}

async function getState() {
  const job = await getJob();
  return { ok: true, job, ...(await narrationFor(job)) };
}

// ---------------------------------------------------------------------------
// Loading a book
// ---------------------------------------------------------------------------

const BOOK_TAB_PATTERNS = ["https://availabooks.org/*", "https://*.github.io/*"];

/**
 * Asks a tab for its book: the active tab first, then any other open beta or
 * availabooks.org tab. A tab open since before the extension was (re)loaded
 * gets the content script added first.
 */
async function extractFromTabs(onlyTab = null) {
  const [active] = onlyTab ? [onlyTab] : await chrome.tabs.query({ active: true, currentWindow: true });
  const others = onlyTab ? [] : await chrome.tabs.query({ url: BOOK_TAB_PATTERNS });
  const candidates = [active, ...others].filter(
    (tab, index, all) => tab?.id != null && /^https:\/\/(availabooks\.org|[^/]+\.github\.io)\//.test(tab.url || "") &&
      !(tab.url || "").includes("/audio-manager") && all.findIndex((other) => other?.id === tab.id) === index,
  );
  let lastError = null;
  for (const tab of candidates) {
    const message = { type: "AVAILABOOKS_EXTRACT_BOOK" };
    let response = await chrome.tabs.sendMessage(tab.id, message).catch(() => null);
    // A tab that just finished loading may not have its content script yet.
    for (let wait = 0; !response && onlyTab && wait < 4; wait++) {
      await sleep(500);
      response = await chrome.tabs.sendMessage(tab.id, message).catch(() => null);
    }
    if (!response) {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content/extractBook.js"] }).catch(() => {});
      response = await chrome.tabs.sendMessage(tab.id, message).catch(() => null);
    }
    if (response?.ok) return { tab, response };
    if (response) lastError = response.error;
  }
  throw new Error(lastError || "Open any chapter of the book's beta (<owner>.github.io/<repo>/) in a tab, then load it.");
}

/**
 * Which clips the book already has (committed, or waiting in the audio
 * manager to be), as a Set of ids. Asked once at load rather than during the
 * run, so the panel can show it before Start.
 */
async function existingClips(repository) {
  const { ids } = await managerCall("listClips", { repo: repository });
  return new Set(ids);
}

/**
 * @param {{ tab?: chrome.tabs.Tab, repository?: string }} [options] - tab: read the
 *   book from this tab only. repository: the book's repository, as the audio
 *   manager knows it (wins over a guess from the address).
 */
async function loadBook({ tab: onlyTab = null, repository: knownRepository = null } = {}) {
  const current = await getJob();
  if (current?.running) {
    return { ok: false, error: "Pause the current run before loading a book." };
  }

  await setLoadProgress("Reading the book's chapters…");
  try {
    let found;
    try {
      found = await extractFromTabs(onlyTab);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    const { tab, response } = found;
    // A repository typed in the panel for this book before wins over a guess.
    const repository =
      knownRepository || (current?.slug === response.slug && current?.repositoryTyped && current.repository) || response.repository || null;

    let exists = new Set();
    let error = null;
    let clipsChecked = false;
    if (repository) {
      await setLoadProgress("Asking the audio manager which clips exist…");
      try {
        exists = await existingClips(repository);
        clipsChecked = true;
      } catch (err) {
        error = err.message;
      }
    } else {
      error = "Couldn't tell which GitHub repository this book is in. Type it above (owner/repo).";
    }

    const job = {
      slug: response.slug,
      audioSlug: response.audioSlug,
      repository,
      repositoryTyped: Boolean(current?.slug === response.slug && current?.repositoryTyped),
      bookTitle: response.bookTitle,
      url: response.url,
      siteTabId: tab.id,
      voicewaveTabId: current?.voicewaveTabId ?? null,
      running: false,
      error,
      // Until the audio manager has said which clips exist, nothing is
      // selected and Start refuses, so existing clips aren't made again.
      clipsChecked,
      stats: { clips: 0, ms: 0 },
      chapters: response.chapters.map((chapter) => ({
        ...chapter,
        items: chapter.items.map((item) => ({
          ...item,
          hasExistingAudio: exists.has(item.id),
          selected: clipsChecked && Boolean(item.text) && !exists.has(item.id),
          status: "pending",
          error: null,
        })),
      })),
    };
    await updateQueue;
    await setJob(job);
    return { ok: true, job, ...(await narrationFor(job)) };
  } finally {
    await setLoadProgress(null);
  }
}

/** Sets the book's repository by hand, and checks its clips again. */
async function setRepository(repository) {
  const name = String(repository || "").trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/$/, "");
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(name)) {
    return { ok: false, error: "Type the repository as owner/repo, such as availabooks/interpretation." };
  }
  const job = await getJob();
  if (!job) return { ok: false, error: "Load a book first." };
  if (job.running) return { ok: false, error: "Pause the run first." };
  let exists;
  try {
    exists = await existingClips(name);
  } catch (err) {
    await updateJob((current) => ({ ...current, repository: name, repositoryTyped: true, clipsChecked: false, error: err.message }));
    return { ok: false, error: err.message };
  }
  const result = await updateItems((item) => ({
    ...item,
    hasExistingAudio: exists.has(item.id),
    selected: Boolean(item.text) && !exists.has(item.id),
  }));
  const updated = await updateJob((current) => ({ ...current, repository: name, repositoryTyped: true, clipsChecked: true, error: null }));
  return { ...result, job: updated.job, ...(await narrationFor(updated.job)) };
}

/** Whether the audio manager tab is open and signed in, for the panel. */
async function managerStatus() {
  const tabId = await findManagerTab();
  if (tabId == null) return { ok: true, open: false };
  try {
    return { ok: true, open: true, ...(await managerCall("status")) };
  } catch (err) {
    return { ok: true, open: true, error: err.message };
  }
}

// ---------------------------------------------------------------------------
// Opening a book from the audio manager
// ---------------------------------------------------------------------------

const BETA_URL = /^https:\/\/[a-z0-9-]+\.github\.io\/[A-Za-z0-9._-]+\/$/;
const TAB_LOAD_TIMEOUT_MS = 30000;

/**
 * The audio manager's "Open the book": shows the book's beta in a tab (the
 * one already open, or a new one), then loads it here with the repository
 * the manager picked.
 * @param {string} repository - owner/repo.
 * @param {string} url - The beta's address, https://<owner>.github.io/<repo>/.
 */
async function loadBookFromManager(repository, url) {
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repository || "") || !BETA_URL.test(url || "")) {
    return { ok: false, error: "That isn't a book's beta address." };
  }
  const current = await getJob();
  if (current?.running) {
    return { ok: false, error: "The extension is narrating a book. Pause it in the side panel first." };
  }
  const [open] = await chrome.tabs.query({ url: `${url}*` });
  let tab;
  if (open) {
    tab = await chrome.tabs.update(open.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    tab = await chrome.tabs.create({ url, active: true });
  }
  try {
    tab = await waitForTab(tab.id);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const result = await loadBook({ tab, repository });
  if (!result.ok) return result;
  const items = result.job.chapters.flatMap((chapter) => chapter.items);
  return {
    ok: true,
    bookTitle: result.job.bookTitle,
    chapters: result.job.chapters.length,
    clips: items.length,
    missing: items.filter((item) => !item.hasExistingAudio).length,
    error: result.job.error,
  };
}

/** Resolves with the tab once it has finished loading. */
function waitForTab(tabId) {
  return new Promise((resolve, reject) => {
    const done = (tab) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(tab);
    };
    const onUpdated = (id, info, tab) => {
      if (id === tabId && info.status === "complete") done(tab);
    };
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error("The book's beta took too long to open. Check it has been built (push the beta branch), then try again."));
    }, TAB_LOAD_TIMEOUT_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === "complete") done(tab);
    });
  });
}

// ---------------------------------------------------------------------------
// Voices
// ---------------------------------------------------------------------------

/**
 * The loaded book's narration choices for the panel, as
 * { narration, narrationError }; both null when no book is loaded.
 */
async function narrationFor(job) {
  if (!job) return { narration: null, narrationError: null };
  if (!job.repository) return { narration: null, narrationError: "No repository is set for this book." };
  try {
    return { narration: await fetchBookNarration(job.repository, job.audioSlug), narrationError: null };
  } catch (err) {
    return { narration: null, narrationError: err.message };
  }
}

/** Saves the loaded book's voices, speed and notes to its audio branch (bookNarration.js). */
async function saveNarration(choices, version) {
  const job = await getJob();
  if (!job?.repository) {
    return { ok: false, error: job ? "Set the book's repository first." : "Load a book first." };
  }
  return saveBookNarration(job.repository, job.audioSlug, choices, version ?? null);
}

async function voicewaveTab() {
  const job = await getJob();
  const { origin } = await getSettings();
  const tabId = await findVoicewaveTab(origin, job?.voicewaveTabId);
  if (job && job.voicewaveTabId !== tabId) {
    await updateJob((current) => ({ ...current, voicewaveTabId: tabId }));
  }
  return tabId;
}

async function voiceList() {
  return { ok: true, voices: await listVoices(await voicewaveTab()) };
}

/**
 * @param {string} voice
 * @param {string} text
 * @param {{ written: string, spoken: string }[]} [pronunciations] - The
 *   panel's list, saved or not, so a row can be heard before saving. The
 *   saved list when left out.
 */
async function previewVoice(voice, text, pronunciations) {
  if (!voice) {
    return { ok: false, error: "Choose a voice first." };
  }
  const job = await getJob();
  const list = pronunciations || (job?.repository ? await currentPronunciations(job.repository, job.audioSlug).catch(() => []) : []);
  const narration = job?.repository ? await currentBookNarration(job.repository, job.audioSlug).catch(() => null) : null;
  const audioBase64 = await generateClip(await voicewaveTab(), text, voice, { pronunciations: list, speed: narration?.speed });
  return { ok: true, audioBase64 };
}

// Each book keeps its own pronunciation list in its audio branch.
async function getPronunciations() {
  const job = await getJob();
  if (!job?.repository) {
    return { ok: false, error: job ? "Set the book's repository first." : "Load a book first." };
  }
  return { ok: true, list: await fetchPronunciations(job.repository, job.audioSlug) };
}

async function savePronunciationList(entries, version) {
  const job = await getJob();
  if (!job?.repository) {
    return { ok: false, error: job ? "Set the book's repository first." : "Load a book first." };
  }
  return savePronunciations(job.repository, entries, version ?? null);
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

// A suspended service worker leaves the job with items still "pending";
// pressing Start again resumes from the next one.
let processing = false;

async function startProcessing() {
  const job = await getJob();
  if (!job) {
    return { ok: false, error: "Load a book first." };
  }

  if (!job.repository) {
    return { ok: false, error: "Set the book's repository first." };
  }
  if (!job.clipsChecked) {
    return {
      ok: false,
      error: "It isn't known yet which clips this book already has. Open the audio manager, sign in, then press Set (or Load this book) again.",
    };
  }
  // Fails early, with the reason, when the audio manager isn't open or signed in.
  let voices;
  try {
    await managerCall("listClips", { repo: job.repository });
    ({ voices } = await fetchBookNarration(job.repository, job.audioSlug));
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const selected = job.chapters.flatMap((chapter) => chapter.items).filter((item) => item.selected);
  if (selected.length === 0) {
    return { ok: false, error: "Nothing is selected." };
  }
  for (const role of ["heading", "body"]) {
    if (!voices[role] && selected.some((item) => item.role === role)) {
      return { ok: false, error: `Choose a ${role} voice first.` };
    }
  }

  // Every checked item is (re)queued, including ones done or failed earlier:
  // checking an item is how the user asks for it to be made.
  const result = await updateJob((current) => ({
    ...current,
    running: true,
    error: null,
    runStartedAt: Date.now(),
    stats: { clips: 0, ms: 0 },
    chapters: current.chapters.map((chapter) => ({
      ...chapter,
      items: chapter.items.map((item) => (item.selected ? { ...item, status: "pending", error: null } : item)),
    })),
  }));
  if (!processing) {
    processing = true;
    runLoop().finally(() => {
      processing = false;
    });
  }
  return result;
}

/** The next selected, pending item in book order, with its chapter index. */
function nextItem(job) {
  for (const [chapterIndex, chapter] of job.chapters.entries()) {
    const item = chapter.items.find((candidate) => candidate.selected && candidate.status === "pending");
    if (item) return { chapterIndex, item };
  }
  return null;
}

async function runLoop() {
  // Chrome suspends an idle service worker after ~30 s; a timer alone
  // doesn't count as activity, but an extension API call does.
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
  try {
    for (;;) {
      const job = await getJob();
      if (!job || !job.running) return;

      const next = nextItem(job);
      if (!next) {
        await updateJob((current) => ({ ...current, running: false }));
        return;
      }
      const { chapterIndex, item } = next;

      if (!item.text) {
        await setItemStatus(chapterIndex, item.id, "failed", "No text on the page for this item.");
        continue;
      }

      // Ids are content hashes, so the same text elsewhere in the book (a
      // repeated heading such as "Key Terms") is the same clip. Reuse the
      // one this run already made.
      const twin = job.chapters
        .flatMap((chapter) => chapter.items)
        .find((other) => other.id === item.id && other.status === "done" && other.audioVersion >= job.runStartedAt);
      if (twin) {
        await setItemStatus(chapterIndex, item.id, "done", null, { audioVersion: twin.audioVersion });
        continue;
      }

      const started = Date.now();
      let narration;
      try {
        narration = await currentBookNarration(job.repository, job.audioSlug);
      } catch (err) {
        await stopRun(err.message);
        return;
      }
      const voice = narration.voices[item.role];

      await setItemStatus(chapterIndex, item.id, "generating");
      let audioBase64;
      try {
        audioBase64 = await generateClip(await voicewaveTab(), item.text, voice, {
          midParagraph: item.midParagraph,
          pronunciations: await currentPronunciations(job.repository, job.audioSlug).catch(() => []),
          speed: narration.speed,
        });
      } catch (err) {
        await setItemStatus(chapterIndex, item.id, "failed", err.message);
        if (err.fatal) {
          await stopRun(err.message);
          return;
        }
        await sleep(1000);
        continue;
      }

      // Handed to the audio manager, which keeps it (IndexedDB) until it is
      // committed to the book's audio branch with the next batch.
      await setItemStatus(chapterIndex, item.id, "uploading");
      try {
        await managerCall("queueClip", { repo: job.repository, id: item.id, base64: audioBase64, ms: mp3DurationMs(audioBase64) });
      } catch (err) {
        await setItemStatus(chapterIndex, item.id, "failed", err.message);
        // No audio manager tab, signed out, or no push access: the next clip
        // would fail the same way.
        if (err.fatal) {
          await stopRun(err.message);
          return;
        }
        await sleep(1000);
        continue;
      }

      // audioVersion marks clips made in this run, so repeated text reuses them.
      await setItemStatus(chapterIndex, item.id, "done", null, { audioVersion: Date.now() });
      await updateJob((current) => ({
        ...current,
        stats: { clips: current.stats.clips + 1, ms: current.stats.ms + (Date.now() - started) },
      }));

      const settings = await getSettings();
      await sleep(settings.delayMs);
    }
  } finally {
    clearInterval(keepAlive);
  }
}

function stopRun(error) {
  return updateJob((job) => ({ ...job, running: false, error }));
}

function setItemStatus(chapterIndex, id, status, error = null, extra = {}) {
  if (status === "failed") {
    console.warn(`Narration failed for ${id}: ${error}`);
  }
  return updateItems((item, index) => (index === chapterIndex && item.id === id ? { ...item, status, error, ...extra } : item));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
