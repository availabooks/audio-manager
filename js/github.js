// GitHub REST calls for the audio manager. Everything a book's narration
// needs lives in its repository's `audio` branch (see tools/author/core/
// audioBranch.js): flat <id>.mp3 clips, clips.json ({ id: { bytes, ms, added } }),
// and, written by this tool, narration.json and pronunciations.json.
//
// Changes are made with the Git Data API (blobs, a tree, a commit, then the
// branch ref moved without force), so several clips and clips.json land in
// one commit, and a push by someone else in between is never overwritten:
// the commit is rebuilt on top of theirs and tried again.

const API = "https://api.github.com";
export const BRANCH = "audio";
export const CLIPS_FILE = "clips.json";
export const CLIP_NAME = /^([0-9a-z]{4,12}(?:-[0-9]+)?)\.mp3$/;

const COMMIT_TRIES = 4;
const BLOB_CONCURRENCY = 4;

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function createGitHub(token) {
  async function call(method, path, body, { accept, allow404 = false } = {}) {
    let response;
    try {
      response = await fetch(path.startsWith("http") ? path : `${API}${path}`, {
        method,
        headers: {
          Accept: accept || "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
      });
    } catch (err) {
      throw new GitHubError(`Couldn't reach GitHub: ${err.message}`, 0);
    }
    if (allow404 && response.status === 404) return null;
    if (!response.ok) {
      let detail = "";
      try {
        detail = (await response.json()).message || "";
      } catch {
        // not JSON
      }
      throw new GitHubError(explain(response.status, detail, path), response.status);
    }
    if (accept === "raw") return response;
    if (response.status === 204) return null;
    return response.json();
  }

  function explain(status, detail, path) {
    if (status === 401) return "GitHub didn't accept the token. Sign out and sign in with a new one.";
    if (status === 403 && /rate limit/i.test(detail)) return "GitHub's rate limit was reached. Wait a few minutes, then try again.";
    if (status === 403 || (status === 404 && /\/git\/(refs|blobs|trees|commits)/.test(path))) {
      return `This token can't change that repository (${detail || `HTTP ${status}`}). It needs Contents: Read and write.`;
    }
    return `GitHub: ${detail || `HTTP ${status}`} (${path.replace(API, "")})`;
  }

  const raw = (path) => call("GET", path, null, { accept: "raw" });

  async function user() {
    return call("GET", "/user");
  }

  /**
   * Repositories the token can push to, most recently pushed first.
   * @returns {Promise<{ fullName: string, private: boolean, pushedAt: string, description: string }[]>}
   */
  async function pushableRepos() {
    const repos = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await call("GET", `/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`);
      repos.push(...batch);
      if (batch.length < 100) break;
    }
    return repos
      .filter((repo) => repo.permissions?.push && !repo.archived)
      .map((repo) => ({
        fullName: repo.full_name,
        private: repo.private,
        pushedAt: repo.pushed_at,
        description: repo.description || "",
        defaultBranch: repo.default_branch,
      }));
  }

  async function repo(fullName) {
    return call("GET", `/repos/${fullName}`);
  }

  /** The audio branch's head commit sha, or null when the branch doesn't exist yet. */
  async function headSha(fullName) {
    const ref = await call("GET", `/repos/${fullName}/git/ref/heads/${BRANCH}`, null, { allow404: true });
    return ref ? ref.object.sha : null;
  }

  /**
   * The audio branch's top-level files: { name: { sha, size } }, and the
   * commit and tree they come from. Empty when there is no branch.
   */
  async function branchFiles(fullName) {
    const commitSha = await headSha(fullName);
    if (!commitSha) return { commitSha: null, treeSha: null, files: {} };
    const commit = await call("GET", `/repos/${fullName}/git/commits/${commitSha}`);
    const tree = await call("GET", `/repos/${fullName}/git/trees/${commit.tree.sha}`);
    if (tree.truncated) throw new GitHubError("The audio branch has too many files for GitHub to list.", 0);
    const files = {};
    for (const entry of tree.tree) {
      if (entry.type === "blob") files[entry.path] = { sha: entry.sha, size: entry.size };
    }
    return { commitSha, treeSha: commit.tree.sha, files };
  }

  async function blobText(fullName, sha) {
    const response = await raw(`/repos/${fullName}/git/blobs/${sha}`);
    return response.text();
  }

  /** A blob's bytes, for playing a clip (works for private repositories too). */
  async function blobBytes(fullName, sha) {
    const response = await raw(`/repos/${fullName}/git/blobs/${sha}`);
    return response.arrayBuffer();
  }

  async function createBlob(fullName, bytes) {
    const { sha } = await call("POST", `/repos/${fullName}/git/blobs`, { content: base64FromBytes(bytes), encoding: "base64" });
    return sha;
  }

  async function createTextBlob(fullName, text) {
    const { sha } = await call("POST", `/repos/${fullName}/git/blobs`, { content: text, encoding: "utf-8" });
    return sha;
  }

  /**
   * One commit on the audio branch, made from the branch as it is now.
   * `plan` gets the current files (and a reader for text files) and returns
   * the changes, or null for nothing to do. It may throw to refuse (a JSON
   * file changed since it was read, for example). Retried on top of anyone
   * else's push.
   * @param {string} fullName
   * @param {(current: { files: Record<string, { sha: string, size: number }>, readText: (name: string) => Promise<string | null> }) =>
   *   Promise<{ message: string, put?: Record<string, string>, putText?: Record<string, string>, remove?: string[] } | null>} plan
   *   put: file name → blob sha already created; putText: file name → text; remove: file names.
   * @returns {Promise<{ commitSha: string, files: Record<string, string> } | null>} The new commit and
   *   every put file's new blob sha; null when the plan had nothing to do.
   */
  async function commitToBranch(fullName, plan) {
    for (let attempt = 1; ; attempt++) {
      const current = await branchFiles(fullName);
      const readText = async (name) => (current.files[name] ? blobText(fullName, current.files[name].sha) : null);
      const changes = await plan({ files: current.files, readText });
      if (!changes) return null;

      const entries = [];
      const shas = {};
      for (const [name, sha] of Object.entries(changes.put || {})) {
        entries.push({ path: name, mode: "100644", type: "blob", sha });
        shas[name] = sha;
      }
      for (const [name, text] of Object.entries(changes.putText || {})) {
        const sha = await createTextBlob(fullName, text);
        entries.push({ path: name, mode: "100644", type: "blob", sha });
        shas[name] = sha;
      }
      for (const name of changes.remove || []) {
        if (current.files[name]) entries.push({ path: name, mode: "100644", type: "blob", sha: null });
      }
      if (entries.length === 0) return null;

      const tree = await call("POST", `/repos/${fullName}/git/trees`, {
        ...(current.treeSha ? { base_tree: current.treeSha } : {}),
        tree: entries,
      });
      const commit = await call("POST", `/repos/${fullName}/git/commits`, {
        message: changes.message,
        tree: tree.sha,
        parents: current.commitSha ? [current.commitSha] : [],
      });
      try {
        if (current.commitSha) {
          await call("PATCH", `/repos/${fullName}/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: false });
        } else {
          await call("POST", `/repos/${fullName}/git/refs`, { ref: `refs/heads/${BRANCH}`, sha: commit.sha });
        }
        return { commitSha: commit.sha, files: shas };
      } catch (err) {
        // 422: someone else moved the branch (or made it) first. Rebuild on theirs.
        if (err.status !== 422 || attempt >= COMMIT_TRIES) throw err;
      }
    }
  }

  /**
   * Adds clips (and removes others) in one commit, keeping clips.json in step.
   * @param {string} fullName
   * @param {{ id: string, bytes: ArrayBuffer, ms?: number | null }[]} adds
   * @param {string[]} [removeIds]
   * @param {(text: string) => void} [progress]
   */
  async function saveClips(fullName, adds, removeIds = [], progress = () => {}) {
    // Blobs are made once; only the tree and commit are redone on a retry.
    const blobShas = new Map();
    let next = 0;
    async function worker() {
      while (next < adds.length) {
        const clip = adds[next++];
        blobShas.set(clip.id, await createBlob(fullName, clip.bytes));
        progress(`Uploading ${blobShas.size} of ${adds.length}…`);
      }
    }
    await Promise.all(Array.from({ length: Math.min(BLOB_CONCURRENCY, adds.length) }, worker));
    progress("Committing…");

    const added = today();
    return commitToBranch(fullName, async ({ files, readText }) => {
      const clips = parseClips(await readText(CLIPS_FILE));
      const put = {};
      for (const clip of adds) {
        put[`${clip.id}.mp3`] = blobShas.get(clip.id);
        clips[clip.id] = { bytes: clip.bytes.byteLength, ...(clip.ms ? { ms: Math.round(clip.ms) } : {}), added };
      }
      const remove = [];
      for (const id of removeIds) {
        delete clips[id];
        if (files[`${id}.mp3`]) remove.push(`${id}.mp3`);
      }
      const parts = [];
      if (adds.length) parts.push(`${adds.length} clip(s) recorded`);
      if (remove.length) parts.push(`${remove.length} removed`);
      return {
        message: `Narration: ${parts.join(", ") || "clips.json"} (audio manager)`,
        put,
        putText: { [CLIPS_FILE]: clipsJson(clips) },
        remove,
      };
    });
  }

  /**
   * A JSON file on the audio branch with its version (blob sha) for the next
   * write; { data: null, version: null } when it doesn't exist.
   */
  async function readJson(fullName, name) {
    const { files } = await branchFiles(fullName);
    if (!files[name]) return { data: null, version: null };
    const text = await blobText(fullName, files[name].sha);
    return { data: JSON.parse(text), version: files[name].sha };
  }

  /**
   * Writes a JSON file, only if it is still at `version` (null: doesn't exist
   * yet). Resolves to { ok: true, version } or { ok: false, conflict: { data, version } }.
   */
  async function writeJson(fullName, name, data, version) {
    let conflict = null;
    const result = await commitToBranch(fullName, async ({ files, readText }) => {
      const currentVersion = files[name]?.sha || null;
      if (currentVersion !== (version || null)) {
        const text = await readText(name);
        conflict = { data: text ? JSON.parse(text) : null, version: currentVersion };
        return null;
      }
      return { message: `Narration: ${name} updated (audio manager)`, putText: { [name]: `${JSON.stringify(data, null, 1)}\n` } };
    });
    if (conflict) return { ok: false, conflict };
    return { ok: true, version: result ? result.files[name] : version };
  }

  return { user, pushableRepos, repo, branchFiles, blobBytes, saveClips, readJson, writeJson };
}

export function parseClips(text) {
  if (!text) return {};
  try {
    return JSON.parse(text) || {};
  } catch {
    return {};
  }
}

/** clips.json as audioBranch.js writes it: ids sorted, one-space indent. */
export function clipsJson(clips) {
  const sorted = Object.fromEntries(Object.keys(clips).sort().map((id) => [id, clips[id]]));
  return `${JSON.stringify(sorted, null, 1)}\n`;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

export function base64FromBytes(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, view.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function bytesFromBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
