// Tests js/github.js against an in-memory stand-in for GitHub's Git Data API.
//   node --test tests/

import test from "node:test";
import assert from "node:assert/strict";
import { createGitHub } from "../js/github.js";

/** Just enough of api.github.com for one repository. */
function fakeGitHub() {
  let n = 0;
  const sha = () => `sha${++n}`.padEnd(40, "0");
  const blobs = new Map(); // sha -> Uint8Array
  const trees = new Map(); // sha -> Map(path -> blob sha)
  const commits = new Map(); // sha -> { tree, parents }
  const refs = new Map(); // "heads/audio" -> commit sha
  const hooks = { beforeRefUpdate: null };

  const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  async function handle(method, path, body) {
    let m;
    if ((m = /^\/repos\/o\/r\/git\/ref\/heads\/(.+)$/.exec(path)) && method === "GET") {
      const target = refs.get(`heads/${m[1]}`);
      return target ? json(200, { object: { sha: target } }) : json(404, { message: "Not Found" });
    }
    if ((m = /^\/repos\/o\/r\/git\/refs\/heads\/(.+)$/.exec(path)) && method === "PATCH") {
      if (hooks.beforeRefUpdate) {
        const hook = hooks.beforeRefUpdate;
        hooks.beforeRefUpdate = null;
        await hook();
      }
      const current = refs.get(`heads/${m[1]}`);
      if (!commits.get(body.sha).parents.includes(current)) return json(422, { message: "Update is not a fast forward" });
      refs.set(`heads/${m[1]}`, body.sha);
      return json(200, {});
    }
    if (path === "/repos/o/r/git/refs" && method === "POST") {
      const name = body.ref.replace("refs/", "");
      if (refs.has(name)) return json(422, { message: "Reference already exists" });
      refs.set(name, body.sha);
      return json(201, {});
    }
    if ((m = /^\/repos\/o\/r\/git\/commits\/(\w+)$/.exec(path))) {
      return json(200, { tree: { sha: commits.get(m[1]).tree } });
    }
    if (path === "/repos/o/r/git/commits" && method === "POST") {
      const s = sha();
      commits.set(s, { tree: body.tree, parents: body.parents });
      return json(201, { sha: s });
    }
    if ((m = /^\/repos\/o\/r\/git\/trees\/(\w+)$/.exec(path))) {
      const tree = trees.get(m[1]);
      return json(200, {
        truncated: false,
        tree: [...tree].map(([p, s]) => ({ path: p, type: "blob", sha: s, size: blobs.get(s).length })),
      });
    }
    if (path === "/repos/o/r/git/trees" && method === "POST") {
      const tree = new Map(body.base_tree ? trees.get(body.base_tree) : []);
      for (const entry of body.tree) {
        if (entry.sha === null) tree.delete(entry.path);
        else tree.set(entry.path, entry.sha);
      }
      const s = sha();
      trees.set(s, tree);
      return json(201, { sha: s });
    }
    if (path === "/repos/o/r/git/blobs" && method === "POST") {
      const bytes = body.encoding === "base64" ? Uint8Array.from(atob(body.content), (c) => c.charCodeAt(0)) : new TextEncoder().encode(body.content);
      const s = sha();
      blobs.set(s, bytes);
      return json(201, { sha: s });
    }
    if ((m = /^\/repos\/o\/r\/git\/blobs\/(\w+)$/.exec(path))) {
      return new Response(blobs.get(m[1]), { status: 200 });
    }
    return json(404, { message: `fake: no route ${method} ${path}` });
  }

  const fetch = async (url, init = {}) => handle(init.method || "GET", url.replace("https://api.github.com", ""), init.body ? JSON.parse(init.body) : undefined);

  /** The audio branch's files as text (clips as byte counts). */
  function branch() {
    const head = refs.get("heads/audio");
    if (!head) return null;
    const out = {};
    for (const [p, s] of trees.get(commits.get(head).tree)) {
      out[p] = p.endsWith(".mp3") ? blobs.get(s).length : new TextDecoder().decode(blobs.get(s));
    }
    return out;
  }

  return { fetch, branch, hooks, commitCount: () => commits.size };
}

const clip = (id, size) => ({ id, bytes: new Uint8Array(size).buffer, ms: 1234.4 });

test("the first save creates the audio branch with the clips and clips.json", async (t) => {
  const fake = fakeGitHub();
  t.mock.method(globalThis, "fetch", fake.fetch);
  const gh = createGitHub("token");
  await gh.saveClips("o/r", [clip("abcd12", 10), clip("efgh34", 20)]);
  const files = fake.branch();
  assert.equal(files["abcd12.mp3"], 10);
  assert.equal(files["efgh34.mp3"], 20);
  const clips = JSON.parse(files["clips.json"]);
  assert.deepEqual(Object.keys(clips), ["abcd12", "efgh34"]);
  assert.equal(clips.abcd12.bytes, 10);
  assert.equal(clips.abcd12.ms, 1234);
  assert.match(clips.abcd12.added, /^\d{4}-\d{2}-\d{2}$/);
});

test("later saves keep earlier clips, and removals drop the file and its entry", async (t) => {
  const fake = fakeGitHub();
  t.mock.method(globalThis, "fetch", fake.fetch);
  const gh = createGitHub("token");
  await gh.saveClips("o/r", [clip("aaaa11", 5)]);
  await gh.saveClips("o/r", [clip("bbbb22", 6)]);
  await gh.saveClips("o/r", [], ["aaaa11"]);
  const files = fake.branch();
  assert.equal(files["aaaa11.mp3"], undefined);
  assert.equal(files["bbbb22.mp3"], 6);
  assert.deepEqual(Object.keys(JSON.parse(files["clips.json"])), ["bbbb22"]);
});

test("a push by someone else in between is kept, not overwritten", async (t) => {
  const fake = fakeGitHub();
  t.mock.method(globalThis, "fetch", fake.fetch);
  const gh = createGitHub("token");
  const other = createGitHub("token");
  await gh.saveClips("o/r", [clip("aaaa11", 5)]);
  // Just before our ref update, another narrator commits a clip.
  fake.hooks.beforeRefUpdate = () => other.saveClips("o/r", [clip("cccc33", 7)]);
  await gh.saveClips("o/r", [clip("bbbb22", 6)]);
  const files = fake.branch();
  assert.equal(files["cccc33.mp3"], 7);
  assert.equal(files["bbbb22.mp3"], 6);
  assert.deepEqual(Object.keys(JSON.parse(files["clips.json"])), ["aaaa11", "bbbb22", "cccc33"]);
});

test("writeJson refuses a stale version and returns the newer file", async (t) => {
  const fake = fakeGitHub();
  t.mock.method(globalThis, "fetch", fake.fetch);
  const gh = createGitHub("token");
  const first = await gh.writeJson("o/r", "narration.json", { notes: "one" }, null);
  assert.equal(first.ok, true);
  const read = await gh.readJson("o/r", "narration.json");
  assert.deepEqual(read, { data: { notes: "one" }, version: first.version });

  const second = await gh.writeJson("o/r", "narration.json", { notes: "two" }, first.version);
  assert.equal(second.ok, true);
  const stale = await gh.writeJson("o/r", "narration.json", { notes: "three" }, first.version);
  assert.equal(stale.ok, false);
  assert.deepEqual(stale.conflict, { data: { notes: "two" }, version: second.version });
  assert.deepEqual(JSON.parse(fake.branch()["narration.json"]), { notes: "two" });
});

test("reading a file from a book with no audio branch gives nothing, not an error", async (t) => {
  const fake = fakeGitHub();
  t.mock.method(globalThis, "fetch", fake.fetch);
  const gh = createGitHub("token");
  assert.deepEqual(await gh.readJson("o/r", "pronunciations.json"), { data: null, version: null });
  assert.equal(fake.branch(), null);
});
