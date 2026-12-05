// Vendored copy of https://usemycloud.org/sdk/v0/usemycloud.js, SDK 0.3.0, fetched 2026-12-05
// (sha256 3a4ba278a16cc19cfd7b37609c307157a7e871556b24855a3f71e10940890e51 before this header). Kept here so the code that runs next to
// narrators' GitHub tokens never changes without a review. To update: fetch it again, read the diff, and
// replace everything below this header.

// usemycloud.js — UseMyCloud client SDK.
// Zero-dependency ES module that lets any static website save data, files and
// AI requests into its visitor's own Personal Cloud Hub.
//
//   import { UseMyCloud } from 'https://usemycloud.org/sdk/v0/usemycloud.js';
//   const cloud = new UseMyCloud({ scopes: ['data'] });
//   button.onclick = () => cloud.connect(nameInput.value);   // must run in a click
//   await cloud.db.collection('notes').put('a', { text: 'hi' });
//
// The hub only ever sees this site's origin; it keeps every site's data apart.
// With { encrypt: true }, values and files are locked in the browser before they
// are sent, with a key only the visitor's own devices can unlock.

export const SDK_VERSION = '0.3.0';

const SESSION_KEY = 'usemycloud:session';
const HUB_KEY = 'usemycloud:hub';
const SCOPES = ['data', 'files', 'ai'];
const NAME_RE = /^[A-Za-z0-9._~-]{1,128}$/;
const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
// Aliases: the hub picks a current model, so sites keep working as Cloudflare retires models.
const TEXT_MODEL = 'chat';
const EMBED_MODEL = 'embed';

export class CloudError extends Error {
  /**
   * @param {string} code    stable machine code, e.g. "denied", "site_quota_exceeded"
   * @param {string} [message] human-readable explanation
   * @param {number} [status]  HTTP status from the hub, 0 when not from the hub
   */
  constructor(code, message, status = 0) {
    super(message || code);
    this.name = 'CloudError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Turns what a person types into a hub origin:
 *   "alice"                                   -> https://cloud-hub.alice.workers.dev
 *   "cloud-hub.alice.workers.dev"             -> https://cloud-hub.alice.workers.dev
 *   "https://usemycloud-hub.alice.workers.dev/whatever" -> https://usemycloud-hub.alice.workers.dev (older hubs)
 *   "localhost:8787"                          -> http://localhost:8787 (local development)
 */
export function normalizeHubUrl(input) {
  let s = String(input ?? '').trim();
  if (!s) throw new CloudError('invalid_hub', 'Enter your cloud name or hub address.');
  if (SUBDOMAIN_RE.test(s) && s.toLowerCase() !== 'localhost') {
    return `https://cloud-hub.${s.toLowerCase()}.workers.dev`;
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    s = (/^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(s) ? 'http://' : 'https://') + s;
  }
  let url;
  try {
    url = new URL(s);
  } catch {
    throw new CloudError('invalid_hub', 'That does not look like a cloud address.');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && local))) {
    throw new CloudError('invalid_hub', 'Cloud addresses must start with https://');
  }
  return url.origin;
}

function parseScopes(scopes) {
  const list = [...new Set(scopes || ['data'])];
  for (const s of list) {
    if (!SCOPES.includes(s)) throw new CloudError('invalid_scope', `Unknown scope "${s}". Use ${SCOPES.join(', ')}.`);
  }
  return list.length ? list : ['data'];
}

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

function defaultStorage() {
  try {
    const ls = globalThis.localStorage;
    ls.getItem(SESSION_KEY);
    return ls;
  } catch {
    return memoryStorage(); // private mode or storage blocked: stay connected for this page only
  }
}

/** For connections made on a shared computer: forgotten when the tab closes. */
function defaultSharedStorage() {
  try {
    const ss = globalThis.sessionStorage;
    ss.getItem(SESSION_KEY);
    return ss;
  } catch {
    return memoryStorage();
  }
}

function randomState() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function checkName(value, what) {
  if (typeof value !== 'string' || !NAME_RE.test(value)) {
    throw new CloudError(`invalid_${what}`, `A ${what} must be 1-128 characters of A-Z a-z 0-9 . _ ~ -`);
  }
  return value;
}

// ---------- encryption (User-Held Store envelope, draft v1) ----------
// Values are stored as { enc: "usemycloud/v1", iv, ct }: AES-256-GCM with a
// 12-byte random IV, the JSON text as plaintext, and the collection and key as
// additional data, so a host cannot swap one item's ciphertext for another's.
// Files are "UMCE1" + IV + AES-GCM(2-byte type length, content type, bytes).

const ENC_TAG = 'usemycloud/v1';
const FILE_MAGIC = [0x55, 0x4d, 0x43, 0x45, 0x31]; // "UMCE1"
const textEnc = new TextEncoder();
const textDec = new TextDecoder();
const aad = (...parts) => textEnc.encode([ENC_TAG, ...parts].join('|'));
const SHARE_AAD = aad('share');
const SHARE_FILE_AAD = aad('share-file');

export function toB64(bytes) {
  bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < bytes.length; i += 24576) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 24576));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64(str) {
  const s = String(str);
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const importAesKey = (raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

/** True for a value written by an encrypting site. */
export const isEncrypted = (v) =>
  !!v && typeof v === 'object' && v.enc === ENC_TAG && typeof v.iv === 'string' && typeof v.ct === 'string';

async function sealValue(key, value, additional) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = textEnc.encode(JSON.stringify(value ?? null));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: additional }, key, plain);
  return { enc: ENC_TAG, iv: toB64(iv), ct: toB64(ct) };
}

async function openValue(key, sealed, additional) {
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64(sealed.iv), additionalData: additional },
      key,
      fromB64(sealed.ct),
    );
    return JSON.parse(textDec.decode(pt));
  } catch {
    throw new CloudError('decrypt_failed', 'This item could not be unlocked. It may have been saved with a different key.');
  }
}

async function sealFile(key, bytes, contentType, additional) {
  const type = textEnc.encode(String(contentType || 'application/octet-stream').slice(0, 200));
  const plain = new Uint8Array(2 + type.length + bytes.length);
  plain[0] = type.length >> 8;
  plain[1] = type.length & 255;
  plain.set(type, 2);
  plain.set(bytes, 2 + type.length);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: additional }, key, plain));
  const out = new Uint8Array(FILE_MAGIC.length + 12 + ct.length);
  out.set(FILE_MAGIC, 0);
  out.set(iv, FILE_MAGIC.length);
  out.set(ct, FILE_MAGIC.length + 12);
  return out;
}

const isEncryptedFile = (bytes) => bytes.length > FILE_MAGIC.length + 12 && FILE_MAGIC.every((b, i) => bytes[i] === b);

async function openFile(key, bytes, additional) {
  let plain;
  try {
    const iv = bytes.subarray(FILE_MAGIC.length, FILE_MAGIC.length + 12);
    const ct = bytes.subarray(FILE_MAGIC.length + 12);
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: additional }, key, ct));
  } catch {
    throw new CloudError('decrypt_failed', 'This file could not be unlocked. It may have been saved with a different key.');
  }
  const len = (plain[0] << 8) | plain[1];
  return new Blob([plain.subarray(2 + len)], { type: textDec.decode(plain.subarray(2, 2 + len)) });
}

async function toBytes(data) {
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  if (typeof data === 'string') return textEnc.encode(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data);
}

function encodePath(path) {
  const segs = String(path ?? '').split('/');
  if (!segs.length || segs.some((s) => !s || s === '.' || s === '..')) {
    throw new CloudError('invalid_path', 'File paths look like "folder/name.txt" (no empty parts, "." or "..").');
  }
  return segs.map(encodeURIComponent).join('/');
}

export class UseMyCloud extends EventTarget {
  /**
   * @param {object} [options]
   * @param {string[]} [options.scopes]  what to ask for: any of "data", "files", "ai" (default ["data"])
   * @param {boolean} [options.encrypt]  lock values and files in the browser before saving them (default false)
   * @param {Storage} [options.storage]  where to remember the connection (default localStorage)
   * @param {Storage} [options.sharedStorage]  where to keep a shared-computer connection (default sessionStorage)
   * @param {typeof fetch} [options.fetch]  for tests
   * @param {Window} [options.window]       for tests
   */
  constructor(options = {}) {
    super();
    this.scopes = parseScopes(options.scopes);
    this.encrypt = !!options.encrypt;
    this._win = options.window ?? globalThis.window;
    this._storage = options.storage ?? defaultStorage();
    this._sharedStorage = options.sharedStorage ?? defaultSharedStorage();
    this._fetch = options.fetch ?? ((...args) => globalThis.fetch(...args));
    this._session = this._load();
    this.db = new CloudDb(this);
    this.files = new CloudFiles(this);
    this.ai = new CloudAi(this);
  }

  /** True when this site has a token for the visitor's hub. */
  get connected() {
    return !!this._session;
  }

  /** The connected hub's address, e.g. https://cloud-hub.alice.workers.dev */
  get hub() {
    return this._session ? this._session.hub : null;
  }

  /**
   * True when this connection was made on a shared computer (the visitor signed in with
   * their phone, or connect() was asked for one). It is kept only in this tab and ends
   * when the visitor's sign-in on that computer does (30 minutes to 8 hours, as they chose on
   * their phone): see `expiresAt`.
   */
  get sharedComputer() {
    return !!(this._session && this._session.shared);
  }

  /** When a shared-computer connection ends (a Date), or null for a lasting one. */
  get expiresAt() {
    return this._session && this._session.expiresAt ? new Date(this._session.expiresAt * 1000) : null;
  }

  /** What the visitor allowed when connecting. The hub owner can narrow this later. */
  get grantedScopes() {
    return this._session ? [...this._session.scopes] : [];
  }

  /** The last hub this browser connected to (kept after disconnect, handy to pre-fill a form). */
  get lastHub() {
    try {
      return this._storage.getItem(HUB_KEY);
    } catch {
      return null;
    }
  }

  /**
   * Opens the visitor's hub in a pop-up where they sign in with their passkey
   * and approve this site. Call it directly from a click handler, or the
   * browser may block the pop-up.
   * @param {string} [hubInput] cloud name or hub address; defaults to lastHub
   * @param {{sharedComputer?: boolean}} [options] sharedComputer: the visitor is on a shared or
   *   public computer. The hub starts with "sign in with your phone" (a QR code), and the
   *   connection ends with that sign-in (the visitor picks 30 minutes to 8 hours on their phone)
   *   and is forgotten when the tab closes.
   * @returns {Promise<{hub: string, scopes: string[], sharedComputer: boolean}>}
   */
  connect(hubInput, { sharedComputer = false } = {}) {
    let hub;
    try {
      hub = normalizeHubUrl(hubInput ?? this.lastHub);
    } catch (err) {
      return Promise.reject(err);
    }
    const win = this._win;
    if (!win) return Promise.reject(new CloudError('no_window', 'connect() only works in a browser.'));
    const state = randomState();
    const query = new URLSearchParams({ origin: win.location.origin, scopes: this.scopes.join(','), state });
    if (this.encrypt) query.set('keys', '1');
    if (sharedComputer) query.set('shared', '1');
    const popup = win.open(`${hub}/connect?${query}`, 'usemycloud-connect', 'popup,width=480,height=700');
    if (!popup) {
      return Promise.reject(
        new CloudError('popup_blocked', 'Your browser blocked the sign-in window. Allow pop-ups for this site and try again.'),
      );
    }

    return new Promise((resolve, reject) => {
      let finished = false;
      const finish = (fn, value) => {
        if (finished) return;
        finished = true;
        win.removeEventListener('message', onMessage);
        clearInterval(timer);
        fn(value);
      };
      const onMessage = (event) => {
        // Accept replies only from the hub window we opened, for this request.
        if (event.origin !== hub || event.source !== popup) return;
        const data = event.data;
        if (!data || data.state !== state) return;
        if (data.type === 'usemycloud:connected' && typeof data.token === 'string') {
          const scopes = Array.isArray(data.scopes) ? data.scopes.filter((s) => SCOPES.includes(s)) : this.scopes;
          const session = { hub, token: data.token, scopes };
          if (data.shared) {
            session.shared = true;
            if (Number.isFinite(data.expiresAt)) session.expiresAt = data.expiresAt;
          }
          if (this.encrypt) {
            let raw = null;
            try {
              raw = fromB64(data.siteKey);
            } catch {
              /* missing or malformed */
            }
            if (!raw || raw.length !== 32) {
              finish(reject, new CloudError('encryption_unavailable', 'This cloud cannot encrypt data yet. Ask its owner to update it.'));
              return;
            }
            session.key = data.siteKey;
            session.keyId = data.keyId;
          }
          this._save(session);
          finish(resolve, { hub, scopes, sharedComputer: !!session.shared });
        } else if (data.type === 'usemycloud:denied') {
          finish(reject, new CloudError('denied', 'You chose not to connect this site.'));
        }
      };
      const timer = setInterval(() => {
        if (!popup.closed) return;
        clearInterval(timer);
        // Give a reply sent just before the window closed a moment to arrive.
        setTimeout(async () => {
          if (finished) return;
          const reachable = await this._fetch(`${hub}/version`).then((r) => r.ok, () => false);
          if (reachable) return finish(reject, new CloudError('cancelled', 'The sign-in window was closed before connecting.'));
          // Clouds set up before December 2026 live at usemycloud-hub.<name>.workers.dev.
          const older = hub.replace(/^https:\/\/cloud-hub\./, 'https://usemycloud-hub.');
          if (older !== hub && (await this._fetch(`${older}/version`).then((r) => r.ok, () => false))) {
            return finish(
              reject,
              Object.assign(new CloudError('hub_old_address', `Your cloud uses its full address: ${older.replace('https://', '')}. Enter that and try again.`), { hub: older }),
            );
          }
          finish(reject, new CloudError('hub_not_found', 'Could not find a cloud at that address. Check the name and try again.'));
        }, 300);
      }, 400);
      win.addEventListener('message', onMessage);
    });
  }

  /**
   * Signs this site out of the visitor's cloud: forgets the token in this browser at once
   * (`connected` turns false and `change` fires), then cancels the token on the hub so a
   * copy of it can't be used either. Share links this site made stop working too.
   *
   * Returns a Promise that resolves once the hub has answered. It never rejects: if the
   * hub is offline, too old to know this request, or already refuses the token, the
   * token is still gone from this browser. Await it only to wait for the hub's answer.
   * @returns {Promise<void>}
   */
  disconnect() {
    const s = this._session;
    this._drop();
    if (!s) return Promise.resolve();
    // Not this.request(): it needs a session, and the token is already forgotten.
    return this._fetch(`${s.hub}/api/v1/disconnect`, { method: 'POST', headers: { Authorization: `Bearer ${s.token}` } }).then(
      () => undefined,
      () => undefined,
    );
  }

  /**
   * The hub's capabilities report for this site: { origin, scopes, features,
   * files: {used, quota} | null, store, capabilities: { data, files, share, ai, encryption, export } }
   */
  me() {
    return this.request('/api/v1/me');
  }

  /** True when values and files are locked in this browser before saving. */
  get encrypted() {
    return this.encrypt && !!(this._session && this._session.key);
  }

  /**
   * A copy of everything this site saved in the visitor's cloud, in the
   * User-Held Store export format. Encrypted items stay encrypted.
   * @param {{files?: boolean}} [options] include files (default true; needs the "files" scope)
   */
  exportData({ files = true } = {}) {
    return this.request(`/api/v1/export${files ? '' : '?files=0'}`);
  }

  /**
   * Imports this site's entry from an export file. For each item the newer copy wins.
   * @returns {Promise<{origin, data: {written, skipped}, files?: {written, skipped, failed}}>}
   */
  importData(exported) {
    return this.request('/api/v1/import', { method: 'POST', json: exported });
  }

  /**
   * Opens a share link made by any site; no connection needed. Links to encrypted
   * items carry their key after "#", which never reaches a server.
   * @returns {Promise<{kind: 'data', value, updatedAt, expiresAt} | {kind: 'file', blob: Blob, name: string}>}
   */
  static async openShared(link, { fetch: doFetch = (...a) => globalThis.fetch(...a) } = {}) {
    const [url, fragment = ''] = String(link).split('#');
    const k = new URLSearchParams(fragment).get('k');
    let res;
    try {
      res = await doFetch(url);
    } catch {
      throw new CloudError('network', 'Could not reach the cloud this link points to.');
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new CloudError(data.error || `http_${res.status}`, data.message || 'This link does not work any more.', res.status);
    }
    const disposition = res.headers.get('Content-Disposition') || '';
    const key = async () => {
      if (!k) throw new CloudError('key_missing', 'This link is missing the part after "#" that unlocks it.');
      return importAesKey(fromB64(k));
    };
    if (!disposition.startsWith('attachment') && (res.headers.get('Content-Type') || '').startsWith('application/json')) {
      const body = await res.json();
      const value = isEncrypted(body.value) ? await openValue(await key(), body.value, SHARE_AAD) : body.value;
      return { kind: 'data', value, updatedAt: body.updatedAt, expiresAt: body.expiresAt };
    }
    const name = (/filename="([^"]*)"/.exec(disposition) || [])[1] || 'file';
    const bytes = new Uint8Array(await res.arrayBuffer());
    const blob = isEncryptedFile(bytes)
      ? await openFile(await key(), bytes, SHARE_FILE_AAD)
      : new Blob([bytes], { type: res.headers.get('Content-Type') || 'application/octet-stream' });
    return { kind: 'file', blob, name };
  }

  /** This site's AES key (encrypting mode only). */
  async _key() {
    const raw = this._session && this._session.key;
    if (!raw) throw new CloudError('locked', "Connect to your cloud again to unlock this site's data.");
    if (!this._cryptoKey || this._cryptoKeyRaw !== raw) {
      this._cryptoKey = await importAesKey(fromB64(raw));
      this._cryptoKeyRaw = raw;
    }
    return this._cryptoKey;
  }

  /** A fresh key for one share link, and the "#k=…" part that carries it. */
  async _shareKey() {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    return { key: await importAesKey(raw), fragment: `#k=${toB64(raw)}` };
  }

  /** Low-level authenticated call to the hub API. Most apps use db / files / ai instead. */
  async request(path, { method = 'GET', json, body, headers = {}, as = 'json' } = {}) {
    const session = this._session;
    if (!session) throw new CloudError('not_connected', 'Connect to your cloud first.');
    const h = { Authorization: `Bearer ${session.token}`, ...headers };
    let payload = body;
    if (json !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(json);
    }
    let res;
    try {
      res = await this._fetch(session.hub + path, { method, headers: h, body: payload });
    } catch {
      throw new CloudError('network', 'Could not reach your cloud. Check your connection and try again.');
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const code = data.error || `http_${res.status}`;
      // The token is gone for good (revoked, replaced or invalid): forget it.
      if (res.status === 401) this._drop();
      throw new CloudError(code, data.message || code, res.status);
    }
    return as === 'blob' ? res.blob() : res.json();
  }

  _load() {
    // A shared-computer connection (this tab only) comes first.
    for (const store of [this._sharedStorage, this._storage]) {
      try {
        const s = JSON.parse(store.getItem(SESSION_KEY));
        // An encrypting site needs its key; a session saved without one must connect again.
        if (!s || typeof s.hub !== 'string' || typeof s.token !== 'string' || !Array.isArray(s.scopes) || (this.encrypt && !s.key)) continue;
        if (s.expiresAt && s.expiresAt * 1000 <= Date.now()) {
          store.removeItem(SESSION_KEY);
          continue;
        }
        return s;
      } catch {
        /* missing or corrupt */
      }
    }
    return null;
  }

  _save(session) {
    this._session = session;
    try {
      if (session.shared) {
        // Kept only in this tab, and nothing left behind in this browser for the next person
        // (not even the cloud's address).
        this._sharedStorage.setItem(SESSION_KEY, JSON.stringify(session));
      } else {
        this._storage.setItem(SESSION_KEY, JSON.stringify(session));
        this._storage.setItem(HUB_KEY, session.hub);
      }
    } catch {
      /* storage full or blocked: still connected for this page */
    }
    this.dispatchEvent(new Event('change'));
  }

  _drop() {
    if (!this._session) return;
    this._session = null;
    for (const store of [this._sharedStorage, this._storage]) {
      try {
        store.removeItem(SESSION_KEY);
      } catch {
        /* ignore */
      }
    }
    this.dispatchEvent(new Event('change'));
  }
}

/** Private Database: JSON documents grouped in named collections. */
class CloudDb {
  constructor(cloud) {
    this._cloud = cloud;
  }

  /** @param {string} name 1-128 chars of A-Z a-z 0-9 . _ ~ - */
  collection(name) {
    return new Collection(this._cloud, checkName(name, 'collection'));
  }

  /** A unique key that sorts by creation time, e.g. for notes or bookmarks. */
  newKey() {
    const rand = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => (b % 36).toString(36)).join('');
    return `${Date.now().toString(36).padStart(9, '0')}-${rand}`;
  }
}

class Collection {
  constructor(cloud, name) {
    this._cloud = cloud;
    this.name = name;
  }

  _path(key) {
    return `/api/v1/data/${this.name}${key === undefined ? '' : `/${checkName(key, 'key')}`}`;
  }

  async _seal(key, value) {
    if (!this._cloud.encrypt) return value;
    return sealValue(await this._cloud._key(), value, aad('data', this.name, key));
  }

  /** Values saved before a site turned on encryption are returned as they are. */
  async _open(key, value) {
    if (!this._cloud.encrypt || !isEncrypted(value)) return value;
    return openValue(await this._cloud._key(), value, aad('data', this.name, key));
  }

  /** The stored value, or null if there is none. */
  async get(key) {
    let stored;
    try {
      stored = (await this._cloud.request(this._path(key))).value;
    } catch (err) {
      if (err.code === 'not_found') return null;
      throw err;
    }
    return this._open(key, stored);
  }

  /** Saves any JSON value (up to 512 KB as stored; encryption adds about a third). Returns { key, updatedAt }. */
  put(key, value) {
    const path = this._path(key); // validates now, before anything async
    return this._seal(key, value).then((json) => this._cloud.request(path, { method: 'PUT', json }));
  }

  /**
   * A read-only link to one value that anyone holding it can open (with
   * UseMyCloud.openShared), valid for `expiresIn` seconds (1 minute to 30 days, default 7 days).
   * By default the link shows the value as it is when opened; `snapshot: true`
   * shares a copy as it is now. Encrypting sites always share a copy, locked
   * with a new key that travels after the link's "#".
   * @returns {Promise<{url: string, id: string, expiresAt: number}>}
   */
  share(key, options = {}) {
    checkName(key, 'key'); // validates now, before anything async
    return this._share(key, options);
  }

  async _share(key, { expiresIn, snapshot = false } = {}) {
    if (!this._cloud.encrypt && !snapshot) {
      return this._cloud.request('/api/v1/share', { method: 'POST', json: { collection: this.name, key, expiresIn } });
    }
    const value = await this.get(key);
    if (value === null) throw new CloudError('not_found', 'Nothing is saved under that key.', 404);
    if (!this._cloud.encrypt) return this._cloud.request('/api/v1/share', { method: 'POST', json: { value, expiresIn } });
    const { key: shareKey, fragment } = await this._cloud._shareKey();
    const sealed = await sealValue(shareKey, value, SHARE_AAD);
    const link = await this._cloud.request('/api/v1/share', { method: 'POST', json: { value: sealed, expiresIn } });
    return { ...link, url: link.url + fragment };
  }

  delete(key) {
    return this._cloud.request(this._path(key), { method: 'DELETE' });
  }

  /**
   * One page of documents in key order.
   * @returns {Promise<{items: {key, value, updatedAt}[], next: string|null}>}
   */
  async list({ prefix, after, limit } = {}) {
    const q = new URLSearchParams();
    if (prefix) q.set('prefix', prefix);
    if (after) q.set('after', after);
    if (limit) q.set('limit', String(limit));
    const qs = q.toString();
    const page = await this._cloud.request(this._path() + (qs ? `?${qs}` : ''));
    if (this._cloud.encrypt) {
      page.items = await Promise.all(page.items.map(async (i) => ({ ...i, value: await this._open(i.key, i.value) })));
    }
    return page;
  }

  /** Every document (follows pages). */
  async all({ prefix } = {}) {
    const out = [];
    let after;
    do {
      const page = await this.list({ prefix, after, limit: 1000 });
      out.push(...page.items);
      after = page.next;
    } while (after);
    return out;
  }
}

/**
 * Files in this site's folder of the visitor's cloud: the R2 File Vault when the
 * visitor has one, otherwise small files kept in the hub's database (see
 * `(await cloud.me()).capabilities.files` for the storage kind and room left).
 */
class CloudFiles {
  constructor(cloud) {
    this._cloud = cloud;
  }

  /**
   * @param {string} path e.g. "photos/cat.jpg"
   * @param {Blob|ArrayBuffer|Uint8Array|string} data
   * @param {{contentType?: string, ifMatch?: string, ifNoneMatch?: '*'}} [options]
   *   ifMatch: save only over that version (the etag from upload or list), else a
   *   CloudError with status 412 "precondition_failed", so two devices can't
   *   silently overwrite each other. ifNoneMatch: '*' saves only if no file exists yet.
   * @returns {Promise<{path, size, etag, uploaded}>} uploaded is an ISO time, as in list()
   */
  upload(path, data, options = {}) {
    encodePath(path); // validates now, before anything async
    return this._upload(path, data, options);
  }

  async _upload(path, data, { contentType, ifMatch, ifNoneMatch } = {}) {
    const conditions = {};
    if (ifMatch) conditions['If-Match'] = ifMatch;
    if (ifNoneMatch) conditions['If-None-Match'] = ifNoneMatch;
    const type =
      contentType ||
      (data instanceof Blob && data.type) ||
      (typeof data === 'string' ? 'text/plain;charset=utf-8' : 'application/octet-stream');
    if (this._cloud.encrypt) {
      const sealed = await sealFile(await this._cloud._key(), await toBytes(data), type, aad('file', path));
      return this._put(path, new Blob([sealed], { type: 'application/octet-stream' }), undefined, conditions);
    }
    return this._put(path, data instanceof Blob ? data : new Blob([data], { type }), contentType, conditions);
  }

  _put(path, blob, contentType, conditions = {}) {
    return this._cloud.request(`/api/v1/files/${encodePath(path)}`, {
      method: 'PUT',
      body: blob,
      headers: {
        'Content-Type': contentType || blob.type || 'application/octet-stream',
        // Browsers set this themselves; other runtimes need it for the hub's size checks.
        'Content-Length': String(blob.size),
        ...conditions,
      },
    });
  }

  /** @returns {Promise<Blob>} */
  download(path) {
    const request = this._cloud.request(`/api/v1/files/${encodePath(path)}`, { as: 'blob' });
    return this._cloud.encrypt ? request.then((blob) => this._unseal(path, blob)) : request;
  }

  async _unseal(path, blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // Files saved before the site turned on encryption are returned as they are.
    return isEncryptedFile(bytes) ? openFile(await this._cloud._key(), bytes, aad('file', path)) : blob;
  }

  /** @returns {Promise<{files: {path, size, uploaded, etag}[], cursor: string|null}>} */
  list({ prefix, cursor, limit } = {}) {
    const q = new URLSearchParams();
    if (prefix) q.set('prefix', prefix);
    if (cursor) q.set('cursor', cursor);
    if (limit) q.set('limit', String(limit));
    const qs = q.toString();
    return this._cloud.request(`/api/v1/files${qs ? `?${qs}` : ''}`);
  }

  delete(path) {
    return this._cloud.request(`/api/v1/files/${encodePath(path)}`, { method: 'DELETE' });
  }

  /**
   * A download link anyone can open, valid for `expiresIn` seconds (1 minute to 30 days, default 7 days).
   * Encrypting sites share a copy saved under "umc.shares/", locked with a new
   * key that travels after the link's "#"; open it with UseMyCloud.openShared.
   * @returns {Promise<{url: string, id: string, expiresAt: number}>}
   */
  share(path, options = {}) {
    encodePath(path); // validates now, before anything async
    return this._share(path, options);
  }

  async _share(path, { expiresIn } = {}) {
    if (!this._cloud.encrypt) return this._cloud.request('/api/v1/share', { method: 'POST', json: { path, expiresIn } });
    const blob = await this.download(path);
    const { key, fragment } = await this._cloud._shareKey();
    const sealed = await sealFile(key, new Uint8Array(await blob.arrayBuffer()), blob.type, SHARE_FILE_AAD);
    const copy = `umc.shares/${this._cloud.db.newKey()}/${path.split('/').pop()}`;
    await this._put(copy, new Blob([sealed], { type: 'application/octet-stream' }));
    const link = await this._cloud.request('/api/v1/share', { method: 'POST', json: { path: copy, expiresIn } });
    return { ...link, url: link.url + fragment };
  }
}

/** AI on the visitor's own free Workers AI allowance. */
class CloudAi {
  constructor(cloud) {
    this._cloud = cloud;
  }

  /**
   * @param {string | {role: string, content: string}[]} input a prompt or chat messages
   * @param {{maxTokens?: number, model?: string}} [options]
   * @returns {Promise<string>} the model's reply
   */
  async chat(input, { maxTokens, model = TEXT_MODEL } = {}) {
    const payload = typeof input === 'string' ? { prompt: input } : { messages: input };
    if (maxTokens) payload.max_tokens = maxTokens;
    const { result } = await this.run(model, payload);
    return (result && result.response) || '';
  }

  /** @returns {Promise<number[][]>} one vector per input string */
  async embed(text) {
    const { result } = await this.run(EMBED_MODEL, { text });
    return result && result.data;
  }

  /** Calls any model the hub allows. Returns { model, result }. */
  run(model, input) {
    return this._cloud.request('/api/v1/ai', { method: 'POST', json: { model, input } });
  }

  /** The models this hub allows. */
  async models() {
    return (await this._cloud.request('/api/v1/ai')).models;
  }
}
