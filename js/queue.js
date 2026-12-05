// Clips waiting to be committed, kept in IndexedDB so closing or reloading
// the page never loses one: they are committed when it opens again. A clip
// counts as saved once it is here; the extension moves on to the next one
// while the committer gathers clips into batched commits.

const DB_NAME = "availabooks-audio-manager";
const STORE = "pending";

let dbPromise = null;

function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function run(mode, fn) {
  return db().then(
    (database) =>
      new Promise((resolve, reject) => {
        const tx = database.transaction(STORE, mode);
        const result = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(result?.result ?? result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
      }),
  );
}

/**
 * @typedef {{ key: string, repo: string, id: string, bytes: ArrayBuffer, ms: number | null,
 *   source: string, queuedAt: number, error?: string | null }} PendingClip
 */

/** Adds or replaces a clip (the same id again is the newer recording). */
export function addPending({ repo, id, bytes, ms = null, source = "upload" }) {
  return run("readwrite", (store) => store.put({ key: `${repo}/${id}`, repo, id, bytes, ms, source, queuedAt: Date.now(), error: null }));
}

/** @returns {Promise<PendingClip[]>} */
export function allPending() {
  return run("readonly", (store) => store.getAll());
}

export function removePending(keys) {
  return run("readwrite", (store) => {
    for (const key of keys) store.delete(key);
  });
}

export function markPendingError(keys, error) {
  return allPending().then((clips) =>
    run("readwrite", (store) => {
      for (const clip of clips) {
        if (keys.includes(clip.key)) store.put({ ...clip, error });
      }
    }),
  );
}
