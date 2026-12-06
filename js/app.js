import { createGitHub, BRANCH, CLIPS_FILE, CLIP_NAME, parseClips, bytesFromBase64 } from "./github.js";
import { addPending, allPending, removePending, markPendingError } from "./queue.js";
import { looksLikeMp3, durationMs } from "./mp3.js";
import { createVault, vaultMessage } from "./vault.js";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const TOKEN_KEY = "aam.token";
const BOOK_CACHE_KEY = "aam.isBook";
const LAST_REPO_KEY = "aam.lastRepo";

// Clips gather for this long before a commit, so a run makes a commit every
// few clips instead of one per clip. Uploads from this page commit at once.
const BATCH_WAIT_MS = 20000;
const BATCH_MAX = 25;
const COMMIT_CHECK_MS = 3000;
const CLIP_PAGE = 300;

// JSON files the extension may read and write on a book's audio branch.
const JSON_FILES = new Set(["narration.json", "pronunciations.json"]);

const CLIP_ID = /^[0-9a-z]{4,12}(?:-[0-9]+)?$/;
const REPO_NAME = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

const $ = (id) => document.getElementById(id);

const state = {
  gh: null,
  user: null,
  token: null,
  tokenSource: null, // "local" | "session" | "cloud"
  repos: [],
  isBook: JSON.parse(localStorage.getItem(BOOK_CACHE_KEY) || "{}"),
  access: new Map(), // repo → true | error message
  repo: null, // full name of the open repository
  files: {}, // the open repository's audio-branch files
  clips: {}, // its clips.json
  pending: [],
  committing: false,
  forceCommit: false,
  clipLimit: CLIP_PAGE,
  selected: new Set(),
  extensionConnected: false,
};

// ---------------------------------------------------------------------------
// Activity log
// ---------------------------------------------------------------------------

function log(text, kind = "") {
  const li = document.createElement("li");
  li.textContent = `${new Date().toLocaleTimeString()} ${text}`;
  if (kind) li.className = kind;
  $("log").prepend(li);
  while ($("log").children.length > 200) $("log").lastChild.remove();
  if (kind === "err") console.warn(text);
}

// ---------------------------------------------------------------------------
// Signing in
//
// The token comes from one of three places, remembered in state.tokenSource:
//   "local"   pasted, kept in this browser (localStorage)
//   "session" pasted, kept in this tab only (sessionStorage)
//   "cloud"   kept in the narrator's own UseMyCloud hub (vault.js), read on
//             each visit; nothing is written to this browser's storage.
// ---------------------------------------------------------------------------

const OFFER_DISMISSED_KEY = "aam.cloudOfferDismissed";
const vault = createVault();

function storedToken() {
  const local = localStorage.getItem(TOKEN_KEY);
  if (local) return { token: local, store: "local" };
  const session = sessionStorage.getItem(TOKEN_KEY);
  return session ? { token: session, store: "session" } : null;
}

function clearStoredToken() {
  localStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(TOKEN_KEY);
}

const SOURCE_LABELS = { local: "token saved in this browser", session: "token for this tab only", cloud: "token from your cloud" };

/**
 * Checks the token with GitHub and opens the workspace.
 * @param {string} token
 * @param {{ store: "local" | "session" | "cloud" }} options
 */
async function signIn(token, { store }) {
  const gh = createGitHub(token);
  const user = await gh.user();
  state.gh = gh;
  state.user = user;
  state.token = token;
  state.tokenSource = store;
  clearStoredToken();
  if (store === "local") localStorage.setItem(TOKEN_KEY, token);
  if (store === "session") sessionStorage.setItem(TOKEN_KEY, token);
  $("user-login").textContent = user.login;
  $("user-avatar").src = user.avatar_url;
  $("token-source").textContent = SOURCE_LABELS[store];
  $("user-box").hidden = false;
  $("sign-in").hidden = true;
  $("cloud-replace-note").hidden = true;
  $("workspace").hidden = false;
  renderSignOutMenu();
  renderCloudOffer();
  log(`Signed in to GitHub as ${user.login} (${SOURCE_LABELS[store]}).`, "ok");
  await loadRepos();
  const last = localStorage.getItem(LAST_REPO_KEY);
  if (!state.repo && last) openRepo(last).catch(() => {});
  scheduleCommit(true);
}

function showSignIn() {
  $("cloud-hub").value = vault.lastHub;
  $("user-box").hidden = true;
  $("workspace").hidden = true;
  $("cloud-offer").hidden = true;
  $("sign-in").hidden = false;
}

/**
 * Signs out here. The hub connection is dropped too, or the next visit would
 * sign straight back in; with forget, the token is deleted from the hub first.
 */
async function signOut({ forget = false } = {}) {
  $("sign-out-menu").open = false;
  if (forget && vault.connected) {
    try {
      await vault.forgetToken();
      log("Deleted the token from your cloud.", "ok");
    } catch (err) {
      log(`Couldn't delete the token from your cloud: ${vaultMessage(err)}`, "err");
      return;
    }
  }
  if (vault.connected) await vault.disconnect();
  clearStoredToken();
  state.gh = null;
  state.user = null;
  state.token = null;
  state.tokenSource = null;
  state.repo = null;
  state.access.clear();
  showSignIn();
  log("Signed out.");
}

function renderSignOutMenu() {
  $("sign-out-forget").hidden = !vault.connected;
}

/** The "save this token to your cloud" banner, after a pasted sign-in. */
function renderCloudOffer() {
  const show = Boolean(state.gh) && state.tokenSource !== "cloud" && !vault.connected && !localStorage.getItem(OFFER_DISMISSED_KEY);
  $("cloud-offer").hidden = !show;
  if (show) $("cloud-offer-hub").value = vault.lastHub;
}

/** Saves the signed-in token to the hub; from then on it comes from there. */
async function saveTokenToCloud() {
  await vault.saveToken(state.token, state.user?.login);
  clearStoredToken();
  state.tokenSource = "cloud";
  $("token-source").textContent = SOURCE_LABELS.cloud;
  renderSignOutMenu();
  renderCloudOffer();
  log("Saved your token to your cloud. Other browsers can now sign in by connecting it.", "ok");
}

/** Signs in with the hub's token; false when there's nothing saved there yet. */
async function signInFromCloud() {
  const saved = await vault.loadToken();
  if (!saved) return false;
  try {
    await signIn(saved.token, { store: "cloud" });
  } catch (err) {
    if (err.status !== 401) throw err;
    // An expired or revoked token: ask for a new one, which replaces it.
    showSignIn();
    $("cloud-replace-note").textContent =
      "The token saved in your cloud no longer works (it may have expired or been revoked). Paste a new one; it replaces the old one in your cloud.";
    $("cloud-replace-note").hidden = false;
  }
  return true;
}

$("sign-in-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("sign-in-error").textContent = "";
  const token = $("token-input").value.trim();
  try {
    if (vault.connected) {
      // Connected to a hub: the pasted token is saved there (replacing any old one).
      await signIn(token, { store: "cloud" });
      await saveTokenToCloud();
    } else {
      await signIn(token, { store: $("remember-token").checked ? "local" : "session" });
    }
    $("token-input").value = "";
  } catch (err) {
    $("sign-in-error").textContent = err.message;
  }
});

$("cloud-form").addEventListener("submit", (event) => {
  event.preventDefault();
  $("cloud-error").textContent = "";
  // connect() opens a pop-up, so it runs first, straight from the click.
  vault
    .connect($("cloud-hub").value.trim())
    .then(async () => {
      renderSignOutMenu();
      if (!(await signInFromCloud())) {
        $("cloud-error").textContent = "";
        $("cloud-replace-note").textContent =
          "Your cloud is connected, but no token is saved in it yet. Paste one below and it will be saved to your cloud.";
        $("cloud-replace-note").hidden = false;
        $("token-input").focus();
      }
    })
    .catch((err) => {
      $("cloud-error").textContent = vaultMessage(err);
    });
});

$("cloud-offer-form").addEventListener("submit", (event) => {
  event.preventDefault();
  $("cloud-offer-error").textContent = "";
  vault
    .connect($("cloud-offer-hub").value.trim())
    .then(saveTokenToCloud)
    .catch((err) => {
      $("cloud-offer-error").textContent = vaultMessage(err);
    });
});
$("cloud-offer-dismiss").addEventListener("click", () => {
  localStorage.setItem(OFFER_DISMISSED_KEY, "1");
  renderCloudOffer();
});

$("sign-out").addEventListener("click", () => signOut());
$("sign-out-forget").addEventListener("click", () => {
  if (confirm("Delete your GitHub token from your cloud too? You'll need to paste it again on every device.")) signOut({ forget: true });
});

// The hub can drop this page (disconnected from another tab, or it refused the session).
vault.onChange(() => {
  renderSignOutMenu();
  if (!vault.connected && state.tokenSource === "cloud") {
    log("Your cloud disconnected this page. You stay signed in until you reload.", "err");
  }
});

// ---------------------------------------------------------------------------
// Repository list
// ---------------------------------------------------------------------------

async function loadRepos() {
  $("repo-status").textContent = "Loading repositories…";
  try {
    state.repos = await state.gh.pushableRepos();
    $("repo-status").textContent = `${state.repos.length} repositories you can push to.`;
  } catch (err) {
    $("repo-status").textContent = err.message;
    return;
  }
  renderRepos();
  checkWhichAreBooks();
}

/** Looks for config.json in each repository not checked before, a few at a time. */
async function checkWhichAreBooks() {
  const unchecked = state.repos.filter((repo) => !(repo.fullName in state.isBook));
  let next = 0;
  async function worker() {
    while (next < unchecked.length) {
      const repo = unchecked[next++];
      try {
        const response = await fetch(`https://api.github.com/repos/${repo.fullName}/contents/config.json`, {
          method: "HEAD",
          headers: { Authorization: `Bearer ${state.token}`, Accept: "application/vnd.github+json" },
        });
        state.isBook[repo.fullName] = response.ok;
      } catch {
        continue;
      }
    }
  }
  if (!unchecked.length) return;
  await Promise.all(Array.from({ length: 6 }, worker));
  localStorage.setItem(BOOK_CACHE_KEY, JSON.stringify(state.isBook));
  renderRepos();
}

function renderRepos() {
  const filter = $("repo-filter").value.trim().toLowerCase();
  const booksOnly = $("books-only").checked;
  const list = $("repo-list");
  list.innerHTML = "";
  const shown = state.repos.filter(
    (repo) => (!booksOnly || state.isBook[repo.fullName] !== false) && (!filter || repo.fullName.toLowerCase().includes(filter)),
  );
  for (const repo of shown) {
    const li = document.createElement("li");
    li.title = repo.description || repo.fullName;
    if (repo.fullName === state.repo) li.classList.add("active");
    const name = document.createElement("span");
    name.textContent = repo.fullName;
    const tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = [repo.private ? "private" : "", state.isBook[repo.fullName] === undefined ? "…" : ""].filter(Boolean).join(" ");
    li.append(name, tag);
    li.addEventListener("click", () => openRepo(repo.fullName));
    list.appendChild(li);
  }
  if (!shown.length && state.repos.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "No matching repositories.";
    list.appendChild(li);
  }
}

$("repo-filter").addEventListener("input", renderRepos);
$("books-only").addEventListener("change", renderRepos);
$("repo-manual").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = $("repo-manual-input").value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
  if (!REPO_NAME.test(name)) {
    log(`"${name}" isn't owner/repo.`, "err");
    return;
  }
  openRepo(name);
});

// ---------------------------------------------------------------------------
// One repository
// ---------------------------------------------------------------------------

/** Throws unless signed in with push access to the repository. */
async function requireAccess(repo) {
  if (!state.gh) {
    const err = new Error("The audio manager isn't signed in to GitHub. Sign in there, then try again.");
    err.code = "signed_out";
    throw err;
  }
  if (!REPO_NAME.test(repo || "")) throw new Error(`"${repo}" isn't a repository name (owner/repo).`);
  if (!state.access.has(repo)) {
    try {
      const info = await state.gh.repo(repo);
      state.access.set(repo, info.permissions?.push ? true : `You (${state.user.login}) can't push to ${repo}.`);
    } catch (err) {
      if (err.status === 404) {
        state.access.set(repo, `${repo} doesn't exist, or this token can't see it. Check the token's repository access.`);
      } else {
        throw err;
      }
    }
  }
  const access = state.access.get(repo);
  if (access !== true) {
    const err = new Error(access);
    err.code = "no_access";
    throw err;
  }
}

async function openRepo(repo) {
  try {
    await requireAccess(repo);
  } catch (err) {
    log(err.message, "err");
    throw err;
  }
  if (state.repo !== repo) {
    state.selected.clear();
    state.clipLimit = CLIP_PAGE;
    $("clip-filter").value = "";
  }
  state.repo = repo;
  localStorage.setItem(LAST_REPO_KEY, repo);
  $("repo-title").textContent = repo;
  $("repo-branch-link").href = `https://github.com/${repo}/tree/${BRANCH}`;
  $("repo-beta-link").href = betaUrl(repo);
  $("open-book-status").textContent = "";
  $("repo-empty").hidden = true;
  $("repo-panel").hidden = false;
  renderRepos();
  await refreshRepo();
}

/** The book's beta: its repository's GitHub Pages site. */
function betaUrl(repo) {
  const [owner, name] = repo.split("/");
  return `https://${owner.toLowerCase()}.github.io/${name}/`;
}

/**
 * "Open the book": with the extension, it opens (or reuses) the beta's tab and
 * loads the book in the side panel with this repository; without it, it just
 * opens the beta.
 */
$("open-book").addEventListener("click", async () => {
  const repo = state.repo;
  if (!repo) return;
  const url = betaUrl(repo);
  if (!state.extensionConnected) {
    // Opened straight from the click, so the browser doesn't block it.
    window.open(url, "_blank", "noopener");
    $("open-book-status").textContent = "Opened the beta. Install the VoiceWave Narration extension to load it for narration from here.";
    return;
  }
  $("open-book").disabled = true;
  $("open-book-status").textContent = "Opening the book and loading it in the extension…";
  try {
    const result = await callExtension("loadBook", { repo, url });
    const text = `Loaded “${result.bookTitle}” in the extension: ${result.chapters} chapters, ${result.clips} clips, ${result.missing} without audio. Open the extension's side panel to narrate.`;
    $("open-book-status").textContent = result.error ? `${text} ${result.error}` : text;
    log(`Loaded ${repo} in the extension (${result.missing} of ${result.clips} clips need audio).`, "ok");
  } catch (err) {
    $("open-book-status").textContent = err.message;
    log(`Couldn't load ${repo} in the extension: ${err.message}`, "err");
  } finally {
    $("open-book").disabled = false;
  }
});

async function refreshRepo() {
  if (!state.repo) return;
  const repo = state.repo;
  $("repo-summary").textContent = "Loading…";
  try {
    const { files, commitSha } = await state.gh.branchFiles(repo);
    let clips = {};
    if (files[CLIPS_FILE]) {
      clips = parseClips(await fetchBlobText(repo, files[CLIPS_FILE].sha));
    }
    if (state.repo !== repo) return;
    state.files = files;
    state.clips = clips;
    state.branchExists = Boolean(commitSha);
  } catch (err) {
    $("repo-summary").textContent = err.message;
    log(err.message, "err");
    return;
  }
  renderRepoSummary();
  renderClips();
  await refreshPending();
}

async function fetchBlobText(repo, sha) {
  return new TextDecoder().decode(await state.gh.blobBytes(repo, sha));
}

function committedIds() {
  return Object.keys(state.files)
    .map((name) => CLIP_NAME.exec(name))
    .filter(Boolean)
    .map((match) => match[1])
    .sort();
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatMs(ms) {
  if (!ms) return "";
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function renderRepoSummary() {
  const ids = committedIds();
  const bytes = ids.reduce((sum, id) => sum + (state.files[`${id}.mp3`]?.size || 0), 0);
  const ms = ids.reduce((sum, id) => sum + (state.clips[id]?.ms || 0), 0);
  $("repo-summary").textContent = state.branchExists
    ? `${ids.length} clips · ${formatBytes(bytes)}${ms ? ` · about ${Math.round(ms / 60000)} min of audio` : ""}`
    : "No audio branch yet. The first clip saved creates it.";
}

function renderClips() {
  const filter = $("clip-filter").value.trim().toLowerCase();
  const ids = committedIds().filter((id) => !filter || id.includes(filter));
  $("clip-count").textContent = `(${committedIds().length})`;
  const list = $("clip-list");
  list.innerHTML = "";
  for (const id of ids.slice(0, state.clipLimit)) {
    const info = state.clips[id] || {};
    const li = document.createElement("li");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = state.selected.has(id);
    box.addEventListener("change", () => {
      if (box.checked) state.selected.add(id);
      else state.selected.delete(id);
      $("delete-selected").disabled = state.selected.size === 0;
    });
    const idEl = document.createElement("span");
    idEl.className = "id";
    idEl.textContent = id;
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = [formatBytes(state.files[`${id}.mp3`]?.size || info.bytes || 0), formatMs(info.ms), info.added ? `added ${info.added}` : ""]
      .filter(Boolean)
      .join(" · ");
    const play = playButton(() => state.gh.blobBytes(state.repo, state.files[`${id}.mp3`].sha));
    const spacer = document.createElement("span");
    li.append(box, idEl, meta, play, spacer);
    list.appendChild(li);
  }
  $("clip-more").hidden = ids.length <= state.clipLimit;
  $("delete-selected").disabled = state.selected.size === 0;
}

let playing = null;

function playButton(loadBytes) {
  const button = document.createElement("button");
  button.className = "icon-btn";
  button.textContent = "▶";
  button.title = "Play";
  button.addEventListener("click", async () => {
    if (playing) {
      playing.audio.pause();
      URL.revokeObjectURL(playing.url);
      playing.button.textContent = "▶";
      const wasThis = playing.button === button;
      playing = null;
      if (wasThis) return;
    }
    button.textContent = "…";
    try {
      const url = URL.createObjectURL(new Blob([await loadBytes()], { type: "audio/mpeg" }));
      const audio = new Audio(url);
      playing = { audio, url, button };
      audio.addEventListener("ended", () => {
        button.textContent = "▶";
        URL.revokeObjectURL(url);
        if (playing?.audio === audio) playing = null;
      });
      await audio.play();
      button.textContent = "■";
    } catch (err) {
      button.textContent = "▶";
      log(`Couldn't play the clip: ${err.message}`, "err");
    }
  });
  return button;
}

$("clip-filter").addEventListener("input", () => {
  state.clipLimit = CLIP_PAGE;
  renderClips();
});
$("clip-more").addEventListener("click", () => {
  state.clipLimit += CLIP_PAGE;
  renderClips();
});
$("repo-refresh").addEventListener("click", () => refreshRepo());

$("delete-selected").addEventListener("click", async () => {
  const ids = [...state.selected];
  if (!ids.length || !confirm(`Delete ${ids.length} clip(s) from ${state.repo}'s audio branch?`)) return;
  const repo = state.repo;
  $("delete-selected").disabled = true;
  try {
    await withCommitLock(() => state.gh.saveClips(repo, [], ids));
    log(`Deleted ${ids.length} clip(s) from ${repo}.`, "ok");
    state.selected.clear();
  } catch (err) {
    log(`Couldn't delete: ${err.message}`, "err");
  }
  await refreshRepo();
});

// ---------------------------------------------------------------------------
// Uploading files from this page
// ---------------------------------------------------------------------------

const renameQueue = [];

async function queueFiles(fileList) {
  if (!state.repo) return;
  const files = [...fileList];
  let queued = 0;
  for (const file of files) {
    const match = /^(.*)\.mp3$/i.exec(file.name);
    const id = match ? match[1].toLowerCase() : "";
    if (!CLIP_ID.test(id)) {
      renameQueue.push(file);
      continue;
    }
    if (await queueFile(file, id)) queued++;
  }
  $("upload-status").textContent = queued ? `${queued} file(s) added to the commit queue.` : "";
  if (queued) scheduleCommit(true);
  showNextRename();
}

async function queueFile(file, id) {
  const bytes = await file.arrayBuffer();
  if (!looksLikeMp3(bytes)) {
    log(`${file.name} isn't an MP3 file, so it was skipped.`, "err");
    return false;
  }
  await addPending({ repo: state.repo, id, bytes, ms: await durationMs(bytes), source: "upload" });
  log(`Queued ${id}.mp3 for ${state.repo} (from ${file.name}).`);
  await refreshPending();
  return true;
}

function showNextRename() {
  const file = renameQueue[0];
  $("rename-box").hidden = !file;
  if (!file) return;
  $("rename-file").textContent = file.name;
  $("rename-id").value = "";
  $("rename-id").focus();
}

$("rename-ok").addEventListener("click", async () => {
  const id = $("rename-id").value.trim().toLowerCase().replace(/\.mp3$/, "");
  if (!CLIP_ID.test(id)) {
    log(`"${id}" isn't a clip id: 4–12 lowercase letters or digits, optionally followed by -<number>.`, "err");
    return;
  }
  const file = renameQueue.shift();
  if (await queueFile(file, id)) scheduleCommit(true);
  showNextRename();
});
$("rename-skip").addEventListener("click", () => {
  renameQueue.shift();
  showNextRename();
});

$("file-input").addEventListener("change", (event) => {
  queueFiles(event.target.files);
  event.target.value = "";
});
const dropzone = $("dropzone");
dropzone.addEventListener("dragover", (event) => {
  event.preventDefault();
  dropzone.classList.add("over");
});
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("over"));
dropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  dropzone.classList.remove("over");
  queueFiles(event.dataTransfer.files);
});

// ---------------------------------------------------------------------------
// The commit queue
// ---------------------------------------------------------------------------

async function refreshPending() {
  state.pending = await allPending();
  renderPending();
}

function renderPending() {
  const mine = state.pending.filter((clip) => clip.repo === state.repo);
  const others = state.pending.length - mine.length;
  $("pending-card").classList.toggle("empty", state.pending.length === 0);
  $("pending-count").textContent = state.pending.length
    ? `(${mine.length}${others ? `, plus ${others} for other books` : ""})`
    : "(none)";
  const list = $("pending-list");
  list.innerHTML = "";
  for (const clip of state.pending.slice(0, 200)) {
    const li = document.createElement("li");
    const idEl = document.createElement("span");
    idEl.className = "id";
    idEl.textContent = clip.id;
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = `${clip.repo === state.repo ? "" : `${clip.repo} · `}${formatBytes(clip.bytes.byteLength)}${clip.ms ? ` · ${formatMs(clip.ms)}` : ""} · from ${clip.source}`;
    const play = playButton(async () => clip.bytes);
    const remove = document.createElement("button");
    remove.className = "icon-btn";
    remove.textContent = "×";
    remove.title = "Don't commit this clip";
    remove.addEventListener("click", async () => {
      await removePending([clip.key]);
      refreshPending();
    });
    li.append(document.createElement("span"), idEl, meta, play, remove);
    if (clip.error) {
      const err = document.createElement("span");
      err.className = "err";
      err.textContent = clip.error;
      li.appendChild(err);
    }
    list.appendChild(li);
  }
}

// Every commit goes through this lock, so clip batches, deletions and JSON
// writes from this tab never race each other on the branch ref.
let commitLock = Promise.resolve();
function withCommitLock(fn) {
  const run = commitLock.then(fn);
  commitLock = run.catch(() => {});
  return run;
}

function scheduleCommit(force = false) {
  if (force) state.forceCommit = true;
}

async function commitTick() {
  if (state.committing || !state.gh) return;
  const pending = await allPending();
  state.pending = pending;
  if (!pending.length) {
    state.forceCommit = false;
    renderPending();
    return;
  }
  const oldest = Math.min(...pending.map((clip) => clip.queuedAt));
  const due = state.forceCommit || pending.length >= BATCH_MAX || Date.now() - oldest >= BATCH_WAIT_MS;
  if (!due) {
    const wait = Math.ceil((BATCH_WAIT_MS - (Date.now() - oldest)) / 1000);
    $("commit-status").textContent = `Next commit in about ${wait}s, or press Commit now.`;
    renderPending();
    return;
  }
  state.committing = true;
  state.forceCommit = false;
  const repo = pending[0].repo;
  const batch = pending.filter((clip) => clip.repo === repo).slice(0, BATCH_MAX);
  const keys = batch.map((clip) => clip.key);
  try {
    await requireAccess(repo);
    const result = await withCommitLock(() =>
      state.gh.saveClips(repo, batch, [], (text) => {
        $("commit-status").textContent = `${repo}: ${text}`;
      }),
    );
    // A clip queued again while this batch was committing is newer: keep it.
    const now = await allPending();
    const committedKeys = keys.filter((key) => {
      const current = now.find((clip) => clip.key === key);
      const original = batch.find((clip) => clip.key === key);
      return current && current.queuedAt === original.queuedAt;
    });
    await removePending(committedKeys);
    $("commit-status").textContent = `Committed ${batch.length} clip(s) to ${repo} at ${new Date().toLocaleTimeString()}.`;
    log(`Committed ${batch.length} clip(s) to ${repo}${result ? ` (${result.commitSha.slice(0, 7)})` : ""}.`, "ok");
    if (repo === state.repo) await refreshRepo();
  } catch (err) {
    await markPendingError(keys, err.message);
    $("commit-status").textContent = `Commit failed; trying again shortly. ${err.message}`;
    log(`Commit to ${repo} failed: ${err.message}`, "err");
    // Don't hammer GitHub: wait one batch period before the next try.
    await new Promise((resolve) => setTimeout(resolve, BATCH_WAIT_MS));
  } finally {
    state.committing = false;
    await refreshPending();
  }
}

setInterval(() => commitTick().catch((err) => log(err.message, "err")), COMMIT_CHECK_MS);

$("commit-now").addEventListener("click", () => {
  scheduleCommit(true);
  commitTick();
});

window.addEventListener("beforeunload", (event) => {
  if (state.pending.length) {
    // The clips are kept and committed next time, but say so.
    event.preventDefault();
    event.returnValue = "";
  }
});

// ---------------------------------------------------------------------------
// The extension bridge. The VoiceWave Narration extension's content script
// (extension/content/managerBridge.js) relays calls with window.postMessage.
// ---------------------------------------------------------------------------

const CHANNEL = "availabooks-audio";

const handlers = {
  async hello({ version }) {
    if (!state.extensionConnected) log(`VoiceWave Narration extension connected (version ${version}).`, "ok");
    setExtensionConnected(true);
    return status();
  },

  async status() {
    return status();
  },

  async openRepo({ repo }) {
    await openRepo(repo);
    return { ok: true };
  },

  /** Every clip id the book has, committed or waiting to be. */
  async listClips({ repo }) {
    await requireAccess(repo);
    const { files, commitSha } = await state.gh.branchFiles(repo);
    const ids = new Set(
      Object.keys(files)
        .map((name) => CLIP_NAME.exec(name))
        .filter(Boolean)
        .map((match) => match[1]),
    );
    for (const clip of await allPending()) {
      if (clip.repo === repo) ids.add(clip.id);
    }
    if (state.repo !== repo) openRepo(repo).catch(() => {});
    return { branchExists: Boolean(commitSha), ids: [...ids] };
  },

  async queueClip({ repo, id, base64, ms }) {
    await requireAccess(repo);
    if (!CLIP_ID.test(id || "")) throw new Error(`"${id}" isn't a clip id.`);
    const bytes = bytesFromBase64(base64);
    if (!looksLikeMp3(bytes)) throw new Error("The clip isn't MP3, so it wasn't saved.");
    await addPending({ repo, id, bytes, ms: ms || null, source: "VoiceWave" });
    await refreshPending();
    return { queued: true, pending: state.pending.length };
  },

  async readJson({ repo, name }) {
    if (!JSON_FILES.has(name)) throw new Error(`${name} isn't a file this page reads.`);
    await requireAccess(repo);
    return state.gh.readJson(repo, name);
  },

  async writeJson({ repo, name, data, version }) {
    if (!JSON_FILES.has(name)) throw new Error(`${name} isn't a file this page writes.`);
    await requireAccess(repo);
    const result = await withCommitLock(() => state.gh.writeJson(repo, name, data, version));
    if (result.ok) log(`Saved ${name} for ${repo}.`, "ok");
    return result;
  },
};

function status() {
  return {
    app: "availabooks-audio-manager",
    signedIn: Boolean(state.gh),
    login: state.user?.login || null,
    repo: state.repo,
    pending: state.pending.length,
  };
}

function setExtensionConnected(connected) {
  state.extensionConnected = connected;
  $("ext-status").textContent = connected ? "Extension connected" : "Extension not connected";
  $("ext-status").className = `pill ${connected ? "pill-on" : "pill-off"}`;
}

window.addEventListener("message", async (event) => {
  if (event.source !== window || event.origin !== location.origin) return;
  const message = event.data;
  if (!message || message.channel !== CHANNEL || message.direction !== "to-page") return;
  const reply = (body) => window.postMessage({ channel: CHANNEL, direction: "to-extension", id: message.id, ...body }, location.origin);
  const handler = handlers[message.call];
  if (!handler) {
    reply({ ok: false, error: `Unknown call: ${message.call}` });
    return;
  }
  try {
    reply({ ok: true, result: await handler(message.args || {}) });
  } catch (err) {
    reply({ ok: false, error: err.message, code: err.code || (err.status === 401 ? "signed_out" : undefined) });
  }
});

// Calls from this page to the extension, answered with direction "reply-to-page".
const extensionCalls = new Map();
let nextExtensionCall = 1;

function callExtension(call, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const id = `page-${Date.now()}-${nextExtensionCall++}`;
    const timer = setTimeout(() => {
      extensionCalls.delete(id);
      reject(new Error("The extension didn't answer. Reload the extension and this page, then try again."));
    }, timeoutMs);
    extensionCalls.set(id, (reply) => {
      clearTimeout(timer);
      if (reply.ok) resolve(reply.result);
      else reject(new Error(reply.error || "The extension couldn't do that."));
    });
    window.postMessage({ channel: CHANNEL, direction: "to-extension", type: "extension-call", id, call, args }, location.origin);
  });
}

window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== location.origin) return;
  const message = event.data;
  if (!message || message.channel !== CHANNEL || message.direction !== "reply-to-page") return;
  const done = extensionCalls.get(message.id);
  if (done) {
    extensionCalls.delete(message.id);
    done(message);
  }
});

// Tell an already-loaded content script the page is ready (it also says
// hello by itself when it loads after the page).
window.postMessage({ channel: CHANNEL, direction: "to-extension", type: "page-ready" }, location.origin);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

(async () => {
  // The queue loads on its own; signing in doesn't wait for it.
  refreshPending().catch((err) => log(`Couldn't read the commit queue: ${err.message}`, "err"));
  const stored = storedToken();
  if (stored) {
    try {
      await signIn(stored.token, { store: stored.store });
    } catch (err) {
      showSignIn();
      $("sign-in-error").textContent = `Couldn't sign in with the saved token: ${err.message}`;
    }
    return;
  }
  if (vault.connected) {
    // Connected on an earlier visit: no click needed.
    try {
      if (await signInFromCloud()) return;
    } catch (err) {
      showSignIn();
      $("cloud-error").textContent = vaultMessage(err);
      return;
    }
  }
  showSignIn();
})();
