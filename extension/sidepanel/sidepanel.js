function sendMessage(message) {
  return chrome.runtime.sendMessage(message);
}

// The clip on the book's audio branch. Works for public repositories once
// the clip is committed (the audio manager commits every few clips); for a
// private one, play it in the audio manager instead.
function audioUrl(repository, id, version) {
  const base = `https://raw.githubusercontent.com/${repository}/audio/${id}.mp3`;
  return version ? `${base}?v=${version}` : base;
}

const $ = (id) => document.getElementById(id);

let currentJob = null;
// Chapters the user has expanded, kept across re-renders (by href).
const openChapters = new Set();
// During a run, the chapter opened because it holds the clip being made
// (null when the user had it open already), and the clip last scrolled to.
let autoOpenedChapter = null;
let lastActiveKey = null;

const ACTIVE_STATUSES = new Set(["generating", "uploading"]);

// The phrase last used to select clips. Each clip's text is shown around it,
// marked, until another selection button is used.
let currentPhrase = "";

/** Same as the worker's normalizeForSearch. */
function normalizeForSearch(text) {
  return String(text).toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
}

/**
 * Fills el with about 80 characters of text around the first match of
 * phrase, the match in a <mark>. Returns false when the text has no match.
 * Searches a copy with spaces collapsed, which is also what is shown.
 */
function renderMatch(el, text, phrase) {
  const shown = String(text).replace(/\s+/g, " ").trim();
  const at = normalizeForSearch(shown).indexOf(normalizeForSearch(phrase));
  if (at === -1) return false;
  const length = normalizeForSearch(phrase).length;
  const start = Math.max(0, at - 30);
  const end = Math.min(shown.length, at + length + 40);
  const mark = document.createElement("mark");
  mark.textContent = shown.slice(at, at + length);
  el.append(
    (start > 0 ? "…" : "") + shown.slice(start, at),
    mark,
    shown.slice(at + length, end) + (end < shown.length ? "…" : ""),
  );
  return true;
}

/** The clip a running job is working on, or null. */
function activeItem(job) {
  if (!job?.running) return null;
  for (const [chapterIndex, chapter] of job.chapters.entries()) {
    const item = chapter.items.find((candidate) => ACTIVE_STATUSES.has(candidate.status));
    if (item) return { chapterIndex, chapter, item, key: `${chapterIndex}:${item.id}` };
  }
  return null;
}

/**
 * Opens the chapter holding the clip being made, closing one opened this way
 * before once the run moves to another chapter (never one the user opened).
 * Between two clips nothing is active for a moment; that changes nothing, and
 * the chapter stays open when the run ends. Returns the active clip, if any.
 */
function followActiveChapter(job) {
  const active = activeItem(job);
  const href = active?.chapter.href || null;
  if (href && autoOpenedChapter && autoOpenedChapter !== href) {
    openChapters.delete(autoOpenedChapter);
    autoOpenedChapter = null;
  }
  if (href && !openChapters.has(href)) {
    openChapters.add(href);
    autoOpenedChapter = href;
  }
  return active;
}

// ---------------------------------------------------------------------------
// Failure alert (copied from the Revoicer extension's panel): beep when an
// item newly turns "failed", since a whole-book run is left unattended.
// ---------------------------------------------------------------------------

let lastStatuses = null;
let audioContext = null;

function playFailureAlert() {
  try {
    audioContext ??= new AudioContext();
    audioContext.resume();
    const start = audioContext.currentTime;
    [880, 587].forEach((frequency, index) => {
      const at = start + index * 0.22;
      const oscillator = audioContext.createOscillator();
      const gain = audioContext.createGain();
      oscillator.type = "square";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.2, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.2);
      oscillator.connect(gain).connect(audioContext.destination);
      oscillator.start(at);
      oscillator.stop(at + 0.2);
    });
  } catch (err) {
    console.warn("Could not play the failure alert:", err);
  }
}

function alertOnNewFailures(job) {
  const statuses = new Map();
  for (const [chapterIndex, chapter] of (job?.chapters || []).entries()) {
    for (const item of chapter.items) statuses.set(`${chapterIndex}:${item.id}`, item.status);
  }
  if (lastStatuses) {
    const newlyFailed = [...statuses].some(([key, status]) => status === "failed" && lastStatuses.get(key) !== "failed");
    if (newlyFailed) playFailureAlert();
  }
  lastStatuses = statuses;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function formatDuration(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function renderProgress(job) {
  const selected = job.chapters.flatMap((chapter) => chapter.items).filter((item) => item.selected);
  const done = selected.filter((item) => item.status === "done").length;
  const failed = selected.filter((item) => item.status === "failed").length;
  const remaining = selected.filter((item) => item.status !== "done" && item.status !== "failed").length;

  let text = `${selected.length} selected · ${done} done`;
  if (failed) text += `, ${failed} failed`;
  if (job.running) {
    text += " · running";
    if (job.stats?.clips > 0 && remaining > 0) {
      text += ` · about ${formatDuration((job.stats.ms / job.stats.clips) * remaining)} left`;
    }
  }
  $("progress-summary").textContent = text;
  $("bar-fill").style.width = selected.length ? `${(100 * (done + failed)) / selected.length}%` : "0";
  $("job-error").textContent = job.error || "";
  $("start-btn").disabled = job.running;
  $("pause-btn").disabled = !job.running;
}

function renderItem(job, chapterIndex, item) {
  const li = document.createElement("li");
  li.dataset.key = `${chapterIndex}:${item.id}`;
  if (item.hasExistingAudio) li.classList.add("existing-audio");
  if (job.running && ACTIVE_STATUSES.has(item.status)) li.classList.add("current");

  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = Boolean(item.selected);
  checkbox.title = item.hasExistingAudio ? "Already has audio. Check to make it again." : "No audio yet";
  checkbox.addEventListener("change", () => {
    sendMessage({ type: "SET_ITEM_SELECTED", chapterIndex, id: item.id, selected: checkbox.checked });
  });
  li.appendChild(checkbox);

  const role = document.createElement("span");
  role.className = "role";
  role.textContent = item.role === "heading" ? "H" : "B";
  role.title = item.role === "heading" ? "Heading voice" : "Body voice";
  li.appendChild(role);

  const textEl = document.createElement("span");
  textEl.className = "item-text";
  textEl.title = item.text;
  if (!(currentPhrase && renderMatch(textEl, item.text, currentPhrase))) {
    textEl.textContent = item.text.slice(0, 80) || "(no text)";
  }
  li.appendChild(textEl);

  const statusEl = document.createElement("span");
  statusEl.className = `status status-${item.status}`;
  statusEl.textContent = item.status;
  li.appendChild(statusEl);

  if (job.repository && (item.hasExistingAudio || item.status === "done")) {
    const link = document.createElement("a");
    link.className = "play-link";
    link.href = audioUrl(job.repository, item.id, item.audioVersion);
    link.target = "_blank";
    link.rel = "noopener";
    link.title = "Open the clip in a new tab (once it is committed)";
    link.textContent = "▶";
    li.appendChild(link);
  }

  if (item.status === "failed" && item.error) {
    const errorEl = document.createElement("div");
    errorEl.className = "item-error";
    errorEl.textContent = item.error;
    li.appendChild(errorEl);
  }
  return li;
}

function renderChapter(job, chapterIndex, chapter) {
  const details = document.createElement("details");
  details.className = "chapter";
  details.open = openChapters.has(chapter.href);
  details.addEventListener("toggle", () => {
    if (autoOpenedChapter === chapter.href) autoOpenedChapter = null; // the user's choice now
    if (details.open) {
      openChapters.add(chapter.href);
      if (!details.querySelector("ul")) details.appendChild(renderItems(job, chapterIndex, chapter));
    } else {
      openChapters.delete(chapter.href);
    }
  });

  const summary = document.createElement("summary");
  const selectedCount = chapter.items.filter((item) => item.selected).length;
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = selectedCount > 0 && selectedCount === chapter.items.length;
  checkbox.indeterminate = selectedCount > 0 && selectedCount < chapter.items.length;
  checkbox.disabled = chapter.items.length === 0;
  checkbox.addEventListener("change", () => {
    sendMessage({ type: "SET_CHAPTER_SELECTED", chapterIndex, selected: checkbox.checked });
  });
  summary.appendChild(checkbox);

  const title = document.createElement("span");
  title.className = "chapter-title";
  title.textContent = `${chapter.label}: ${chapter.title}`;
  title.title = title.textContent;
  summary.appendChild(title);

  const counts = document.createElement("span");
  counts.className = "chapter-counts";
  if (chapter.items.length === 0) {
    counts.textContent = "no audio";
  } else {
    const existing = chapter.items.filter((item) => item.hasExistingAudio || item.status === "done").length;
    const failed = chapter.items.filter((item) => item.selected && item.status === "failed").length;
    counts.textContent = `${existing}/${chapter.items.length} have audio · ${selectedCount} selected`;
    if (failed) {
      const failedEl = document.createElement("span");
      failedEl.className = "failed";
      failedEl.textContent = ` · ${failed} failed`;
      counts.appendChild(failedEl);
    }
  }
  summary.appendChild(counts);
  details.appendChild(summary);

  if (details.open) details.appendChild(renderItems(job, chapterIndex, chapter));
  return details;
}

function renderItems(job, chapterIndex, chapter) {
  const ul = document.createElement("ul");
  ul.className = "items";
  for (const item of chapter.items) ul.appendChild(renderItem(job, chapterIndex, item));
  return ul;
}

function renderJob(job) {
  currentJob = job;
  alertOnNewFailures(job);
  const chaptersEl = $("chapters");
  chaptersEl.innerHTML = "";

  if (!job) {
    $("book-summary").textContent = "No book loaded yet. Open any chapter of the book's beta (<owner>.github.io/<repo>/).";
    $("repo-input").value = "";
    $("progress-summary").textContent = "";
    $("job-error").textContent = "";
    $("bar-fill").style.width = "0";
    return;
  }

  const itemCount = job.chapters.reduce((sum, chapter) => sum + chapter.items.length, 0);
  $("book-summary").textContent = `${job.bookTitle} (${job.audioSlug}): ${job.chapters.length} chapters, ${itemCount} clips`;
  if (document.activeElement !== $("repo-input")) $("repo-input").value = job.repository || "";
  renderProgress(job);
  const active = followActiveChapter(job);
  for (const [chapterIndex, chapter] of job.chapters.entries()) {
    chaptersEl.appendChild(renderChapter(job, chapterIndex, chapter));
  }
  // Scroll only when the run moves to another clip, so the user can look
  // around the list between updates.
  const activeKey = active?.key || null;
  if (activeKey && activeKey !== lastActiveKey) {
    const li = chaptersEl.querySelector(`li[data-key="${CSS.escape(activeKey)}"]`);
    if (li) li.scrollIntoView({ block: "center", behavior: "smooth" });
  }
  lastActiveKey = activeKey;
}

// The loaded book's narration choices (voices, speed, notes), kept in the
// app for everyone (background/bookNarration.js). `version` is what the next
// save is checked against.
let narration = null;

function narrationStatus(text, warn = false) {
  $("narration-status").textContent = text;
  $("narration-status").classList.toggle("warn", warn);
}

function savedNarrationText() {
  if (!narration?.version) return "Not saved for this book yet.";
  const when = narration.updatedAt ? `, last ${new Date(narration.updatedAt).toLocaleString()}` : "";
  return `Saved in the book's audio branch for everyone narrating it${when}.`;
}

/**
 * Shows a book's choices. `error` is why they couldn't be loaded.
 * @param {object | null} next
 * @param {string | null} [error]
 */
function renderNarration(next, error) {
  narration = next;
  $("heading-voice").value = next?.voices?.heading || "";
  $("body-voice").value = next?.voices?.body || "";
  $("book-speed").value = next?.speed ?? "";
  $("book-notes").value = next?.notes || "";
  if (error) {
    narrationStatus(`${error} Changes here can't be saved until it loads.`, true);
  } else if (!next) {
    narrationStatus("");
  } else if (next.carriedOver) {
    narrationStatus(`These come from ${next.carriedOver}. Change anything, or press Start, to save them in the book's audio branch.`, true);
  } else {
    narrationStatus(savedNarrationText());
  }
}

function narrationOnScreen() {
  const speedText = $("book-speed").value.trim();
  return {
    voices: { heading: $("heading-voice").value.trim(), body: $("body-voice").value.trim() },
    speed: speedText ? Number(speedText) : null,
    notes: $("book-notes").value.trim(),
  };
}

function sameNarration(a, b) {
  return a.voices.heading === b.voices.heading && a.voices.body === b.voices.body &&
    (a.speed ?? null) === (b.speed ?? null) && (a.notes || "") === (b.notes || "");
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Shows why an action didn't happen, next to the Start button. Chrome
 * silently drops alert() in a side panel, so it can't be used here.
 * @param {string} text - Empty to clear.
 */
function showError(text) {
  $("action-error").textContent = text;
  if (text) console.warn(text);
}

async function act(message) {
  const response = await sendMessage(message);
  if (!response?.ok) {
    showError(response?.error || "Something went wrong.");
    return null;
  }
  showError("");
  if (response.job !== undefined) renderJob(response.job);
  return response;
}

$("open-options").addEventListener("click", (event) => {
  event.preventDefault();
  chrome.runtime.openOptionsPage();
});

$("load-btn").addEventListener("click", async () => {
  $("load-btn").disabled = true;
  try {
    const response = await act({ type: "LOAD_BOOK" });
    if (response) {
      openChapters.clear();
      renderJob(response.job);
      renderNarration(response.narration, response.narrationError);
      if ($("pron-details").open && !pron.loaded) loadPronunciationList();
    }
  } finally {
    $("load-btn").disabled = false;
  }
});

$("start-btn").addEventListener("click", async () => {
  // The run reads the voices from the audio branch, so they must be saved first.
  if (!(await saveNarration())) {
    showError(`Not started: ${$("narration-status").textContent}`);
    return;
  }
  act({ type: "START" });
});
$("pause-btn").addEventListener("click", () => act({ type: "PAUSE" }));
$("retry-btn").addEventListener("click", () => act({ type: "RETRY_FAILED" }));

for (const button of document.querySelectorAll("[data-select]")) {
  button.addEventListener("click", () => {
    currentPhrase = "";
    $("phrase-status").textContent = "";
    act({ type: "SELECT", which: button.dataset.select });
  });
}

/**
 * Selects only the clips whose text contains the typed phrase, opens the
 * chapters they are in, and says how many there are. Selecting doesn't record
 * anything; press Start for that.
 */
async function selectPhrase(phrase = $("phrase-input").value) {
  $("phrase-input").value = phrase;
  if (!normalizeForSearch(phrase)) {
    $("phrase-status").textContent = "Type a word or phrase first.";
    return;
  }
  const previousPhrase = currentPhrase;
  currentPhrase = phrase; // before the reply's re-render, so it shows the matches
  const response = await act({ type: "SELECT", which: "phrase", phrase });
  if (!response) {
    currentPhrase = previousPhrase;
    return;
  }
  const chapters = response.job.chapters.filter((chapter) => chapter.items.some((item) => item.selected));
  const clips = chapters.reduce((sum, chapter) => sum + chapter.items.filter((item) => item.selected).length, 0);
  for (const chapter of chapters) openChapters.add(chapter.href);
  renderJob(response.job);
  $("phrase-status").textContent = clips
    ? `${clips} clip${clips === 1 ? "" : "s"} in ${chapters.length} chapter${chapters.length === 1 ? "" : "s"} ${clips === 1 ? "contains" : "contain"} “${phrase.trim()}” and are selected. Press Start to record them again.`
    : `No clip contains “${phrase.trim()}”. Nothing is selected.`;
}
$("phrase-btn").addEventListener("click", () => selectPhrase());
$("phrase-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter") selectPhrase();
});

/**
 * Saves the book's choices as shown, when they differ from what is saved
 * (or were only this browser's picks). Returns false when they couldn't be
 * saved, with the reason shown.
 */
async function saveNarration() {
  if (!currentJob) return true;
  if (!narration) {
    // They load when the panel opens and with "Load this book"; a failed load
    // (or a panel opened while the service worker was starting) leaves none.
    // Try once more, keeping whatever is typed in the boxes.
    const response = await sendMessage({ type: "GET_STATE" });
    if (!response?.narration) {
      const reason = response?.narrationError || response?.error || "No answer from the extension's background script.";
      narrationStatus(`This book's narration settings couldn't be loaded, so they can't be saved. ${reason}`, true);
      return false;
    }
    narration = response.narration;
    if (!$("heading-voice").value.trim() && !$("body-voice").value.trim()) renderNarration(narration);
  }
  const choices = narrationOnScreen();
  if (choices.speed !== null && !(choices.speed >= 0.5 && choices.speed <= 2)) {
    narrationStatus("Speed must be from 0.5 to 2, or blank for the default.", true);
    return false;
  }
  if (narration.version && !narration.carriedOver && sameNarration(choices, narration)) return true;
  narrationStatus("Saving…");
  const response = await sendMessage({ type: "SAVE_NARRATION", choices, version: narration.version });
  if (response?.ok) {
    renderNarration(response.narration);
    return true;
  }
  if (response?.conflict) {
    renderNarration(response.conflict);
    narrationStatus("Someone else changed this book's settings since you loaded them. Theirs are shown now; make your change again.", true);
    return false;
  }
  narrationStatus(response?.error || "Couldn't save this book's narration settings.", true);
  return false;
}
for (const id of ["heading-voice", "body-voice", "book-speed", "book-notes"]) {
  $(id).addEventListener("change", () => saveNarration());
}

$("load-voices-btn").addEventListener("click", async () => {
  $("voices-status").textContent = "Loading…";
  const response = await sendMessage({ type: "LIST_VOICES" });
  if (!response?.ok) {
    $("voices-status").textContent = "";
    showError(response?.error || "Couldn't load voices.");
    return;
  }
  const list = $("voice-list");
  list.innerHTML = "";
  for (const voice of response.voices) {
    const option = document.createElement("option");
    option.value = voice.id;
    option.label = voice.name || voice.id;
    list.appendChild(option);
  }
  $("voices-status").textContent = response.voices.length
    ? `${response.voices.length} voices. Click a voice box to pick one.`
    : "No voice-list request is set up on the Options page; type voice ids instead.";
});

/** A sample for a voice: the book's first item read by that voice, trimmed. */
function sampleText(role) {
  const item = currentJob?.chapters.flatMap((chapter) => chapter.items).find((candidate) => candidate.role === role && candidate.text);
  const text = item?.text || (role === "heading" ? "Chapter one. Learning objectives." : "This is how the body text of this book will sound.");
  return text.length > 220 ? `${text.slice(0, 220).replace(/\s+\S*$/, "")}.` : text;
}

async function preview(role, button) {
  const voice = $(`${role}-voice`).value.trim();
  button.disabled = true;
  button.textContent = "…";
  try {
    const response = await sendMessage({ type: "PREVIEW_VOICE", voice, text: sampleText(role) });
    if (!response?.ok) {
      showError(response?.error || "Preview failed.");
      return;
    }
    new Audio(`data:audio/mpeg;base64,${response.audioBase64}`).play();
  } finally {
    button.disabled = false;
    button.textContent = "▶";
  }
}
$("preview-heading").addEventListener("click", (event) => preview("heading", event.currentTarget));
$("preview-body").addEventListener("click", (event) => preview("body", event.currentTarget));

// ---------------------------------------------------------------------------
// Pronunciations: the shared list in the app (background/pronunciations.js).
// Edited here as a whole and saved with the version it was loaded at.
// ---------------------------------------------------------------------------

const pron = { entries: [], version: null, updatedAt: null, loaded: false, dirty: false };

function pronStatus(text, dirty = false) {
  $("pron-status").textContent = text;
  $("pron-status").classList.toggle("dirty", dirty);
}

function savedStatus() {
  const when = pron.updatedAt ? `last saved ${new Date(pron.updatedAt).toLocaleString()}` : "not saved yet";
  return `${pron.entries.length} row${pron.entries.length === 1 ? "" : "s"}, ${when}.`;
}

function markDirty() {
  pron.dirty = true;
  pronStatus("Unsaved changes. Save to use them in recordings.", true);
}

function renderPronunciations() {
  const rows = $("pron-rows");
  rows.innerHTML = "";
  $("pron-count").textContent = pron.loaded ? `(${pron.entries.length})` : "";
  pron.entries.forEach((entry, index) => {
    const row = document.createElement("div");
    row.className = "pron-row";

    const written = document.createElement("input");
    written.className = "pron-written";
    written.placeholder = "Written, e.g. &c";
    written.value = entry.written;
    written.addEventListener("input", () => {
      entry.written = written.value;
      markDirty();
    });

    const spoken = document.createElement("input");
    spoken.className = "pron-spoken";
    spoken.placeholder = "Say it as, e.g. et cetera";
    spoken.value = entry.spoken;
    spoken.addEventListener("input", () => {
      entry.spoken = spoken.value;
      markDirty();
    });

    const play = document.createElement("button");
    play.textContent = "▶";
    play.title = "Hear it with the body voice (uses VoiceWave credits)";
    play.addEventListener("click", () => previewPronunciation(entry, play));

    const find = document.createElement("button");
    find.textContent = "Find";
    find.title = "Select the clips that contain it";
    find.addEventListener("click", () => {
      if (entry.written.trim()) selectPhrase(entry.written.trim());
    });

    const remove = document.createElement("button");
    remove.textContent = "×";
    remove.title = "Remove this row";
    remove.addEventListener("click", () => {
      pron.entries.splice(index, 1);
      renderPronunciations();
      markDirty();
    });

    row.append(written, "→", spoken, play, find, remove);
    rows.appendChild(row);
  });
}

async function loadPronunciationList() {
  pronStatus("Loading…");
  const response = await sendMessage({ type: "GET_PRONUNCIATIONS" });
  if (!response?.ok) {
    pronStatus(response?.error || "Couldn't load the list.");
    return;
  }
  pron.entries = response.list.entries.map((entry) => ({ ...entry }));
  pron.version = response.list.version;
  pron.updatedAt = response.list.updatedAt;
  pron.loaded = true;
  pron.dirty = false;
  renderPronunciations();
  if (response.list.carriedOver) {
    pron.dirty = true;
    pronStatus(`${pron.entries.length} rows from ${response.list.carriedOver}. Save to keep them in this book's audio branch.`, true);
  } else {
    pronStatus(savedStatus());
  }
}

/** Rows as they will be saved: trimmed, with fully empty rows left out. */
function pronunciationsToSave() {
  return pron.entries
    .map((entry) => ({ written: entry.written.trim(), spoken: entry.spoken.trim() }))
    .filter((entry) => entry.written || entry.spoken);
}

async function savePronunciationList() {
  if (!pron.loaded) return;
  $("pron-save").disabled = true;
  try {
    const response = await sendMessage({ type: "SAVE_PRONUNCIATIONS", entries: pronunciationsToSave(), version: pron.version });
    if (response?.ok) {
      pron.entries = response.entries.map((entry) => ({ ...entry }));
      pron.version = response.version;
      pron.updatedAt = response.updatedAt;
      pron.dirty = false;
      renderPronunciations();
      pronStatus(`Saved. ${savedStatus()}`);
      return;
    }
    if (response?.conflict) {
      const replace = confirm(
        "Someone else saved the pronunciation list since you loaded it.\n\n" +
          "OK loads their list (your unsaved changes here are dropped). " +
          "Cancel keeps your changes on screen so you can note them, then Reload and add them again.",
      );
      if (replace) {
        pron.entries = response.conflict.entries.map((entry) => ({ ...entry }));
        pron.version = response.conflict.version;
        pron.updatedAt = response.conflict.updatedAt;
        pron.dirty = false;
        renderPronunciations();
        pronStatus(`Loaded the newer list. ${savedStatus()}`);
      } else {
        pronStatus("Not saved: the list changed since you loaded it.", true);
      }
      return;
    }
    pronStatus(response?.error || "Couldn't save the list.", true);
  } finally {
    $("pron-save").disabled = false;
  }
}

/** About a sentence of book text around the row, so it is heard in context. */
function pronunciationSample(written) {
  const needle = normalizeForSearch(written);
  const item = currentJob?.chapters
    .flatMap((chapter) => chapter.items)
    .find((candidate) => normalizeForSearch(candidate.text || "").includes(needle));
  if (!item) return written;
  const text = item.text.replace(/\s+/g, " ").trim();
  const at = normalizeForSearch(text).indexOf(needle);
  const start = text.lastIndexOf(" ", Math.max(0, at - 50)) + 1;
  const endSpace = text.indexOf(" ", at + written.length + 50);
  return text.slice(start, endSpace === -1 ? text.length : endSpace);
}

async function previewPronunciation(entry, button) {
  const written = entry.written.trim();
  if (!written || !entry.spoken.trim()) {
    pronStatus("Fill in both sides of the row first.", true);
    return;
  }
  button.disabled = true;
  try {
    const response = await sendMessage({
      type: "PREVIEW_VOICE",
      voice: $("body-voice").value.trim(),
      text: pronunciationSample(written),
      // The rows on screen, saved or not, so a change can be heard first.
      pronunciations: pronunciationsToSave().filter((row) => row.written && row.spoken),
    });
    if (!response?.ok) {
      showError(response?.error || "Preview failed.");
      return;
    }
    new Audio(`data:audio/mpeg;base64,${response.audioBase64}`).play();
  } finally {
    button.disabled = false;
  }
}

$("pron-add").addEventListener("click", () => {
  if (!pron.loaded) {
    pronStatus("Load a book first.");
    return;
  }
  pron.entries.push({ written: "", spoken: "" });
  renderPronunciations();
  markDirty();
  const inputs = $("pron-rows").querySelectorAll(".pron-written");
  inputs[inputs.length - 1]?.focus();
});
$("pron-save").addEventListener("click", savePronunciationList);
$("pron-reload").addEventListener("click", () => {
  if (pron.dirty && !confirm("Drop your unsaved changes to the pronunciation list?")) return;
  loadPronunciationList();
});
// Loaded when first opened, once a book is loaded.
$("pron-details").addEventListener("toggle", () => {
  if (!$("pron-details").open || pron.loaded) return;
  if (currentJob) loadPronunciationList();
  else pronStatus("Load a book first.");
});

// ---------------------------------------------------------------------------
// Repository and audio manager
// ---------------------------------------------------------------------------

async function setRepository() {
  $("repo-set").disabled = true;
  try {
    const response = await act({ type: "SET_REPOSITORY", repository: $("repo-input").value });
    if (response) {
      renderNarration(response.narration, response.narrationError);
      pron.loaded = false;
      if ($("pron-details").open) loadPronunciationList();
    }
  } finally {
    $("repo-set").disabled = false;
  }
}
$("repo-set").addEventListener("click", setRepository);
$("repo-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter") setRepository();
});

$("open-manager").addEventListener("click", () => sendMessage({ type: "OPEN_MANAGER" }));

async function refreshManagerStatus() {
  const response = await sendMessage({ type: "MANAGER_STATUS" }).catch(() => null);
  let text;
  let good = false;
  if (!response?.open) {
    text = "The audio manager isn't open. Open it and sign in to GitHub; clips are committed from there.";
  } else if (response.error) {
    text = response.error;
  } else if (!response.signedIn) {
    text = "The audio manager is open but not signed in to GitHub.";
  } else {
    good = true;
    text = `Audio manager open, signed in as ${response.login}${response.pending ? ` · ${response.pending} clip(s) waiting to commit` : ""}.`;
  }
  $("manager-status").textContent = text;
  $("manager-dot").className = `dot ${good ? "dot-on" : "dot-off"}`;
  $("open-manager").hidden = good;
}
refreshManagerStatus();
setInterval(refreshManagerStatus, 10000);

// ---------------------------------------------------------------------------
// Live updates
// ---------------------------------------------------------------------------

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.voicewaveJob) {
    const before = currentJob;
    const after = changes.voicewaveJob.newValue || null;
    renderJob(after);
    // Another book (loaded from the audio manager's "Open the book"): show its voices and list.
    if (after && (after.slug !== before?.slug || after.repository !== before?.repository)) {
      openChapters.clear();
      pron.loaded = false;
      sendMessage({ type: "GET_STATE" }).then((response) => {
        renderNarration(response?.narration || null, response?.narrationError || null);
        if ($("pron-details").open) loadPronunciationList();
      });
    }
  }
  if (changes.voicewaveLoadProgress) $("load-progress").textContent = changes.voicewaveLoadProgress.newValue || "";
});

(async () => {
  const response = await sendMessage({ type: "GET_STATE" });
  renderJob(response?.job || null);
  renderNarration(response?.narration || null, response?.narrationError || null);
})();
