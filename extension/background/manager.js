// Calls to the audio manager page (the GitHub Pages app in this repository),
// which is signed in to GitHub and commits clips to each book repository's
// `audio` branch. Calls go through content/managerBridge.js in that tab.

import { getSettings } from "./settings.js";

export const MANAGER_TAB_PATTERNS = ["https://*.github.io/*", "http://localhost/*", "http://127.0.0.1/*"];

/** An error the next clip would hit too (no manager tab, signed out, no access). */
export class ManagerError extends Error {
  constructor(message, fatal = true) {
    super(message);
    this.fatal = fatal;
  }
}

let knownTabId = null;

async function send(tabId, call, args) {
  const message = { type: "AUDIO_MANAGER_CALL", call, args };
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Open since before the extension was (re)loaded: add the bridge, then retry.
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content/managerBridge.js"] });
      return await chrome.tabs.sendMessage(tabId, message);
    } catch {
      return null;
    }
  }
}

/** The open audio manager tab, or null. */
export async function findManagerTab() {
  const { managerUrl } = await getSettings();
  // Book betas are on github.io too; only ask tabs that could be the manager.
  const tabs = (await chrome.tabs.query({ url: MANAGER_TAB_PATTERNS })).filter((tab) => {
    const url = tab.url || "";
    return (managerUrl && url.startsWith(managerUrl)) || url.includes("/audio-manager") || /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url);
  });
  // The configured address first, then the last tab that answered, then the rest.
  const ranked = [
    ...tabs.filter((tab) => managerUrl && tab.url?.startsWith(managerUrl)),
    ...tabs.filter((tab) => tab.id === knownTabId),
    ...tabs,
  ];
  const tried = new Set();
  for (const tab of ranked) {
    if (tried.has(tab.id)) continue;
    tried.add(tab.id);
    const reply = await send(tab.id, "status", {});
    if (reply?.ok && reply.result?.app === "availabooks-audio-manager") {
      knownTabId = tab.id;
      return tab.id;
    }
  }
  knownTabId = null;
  return null;
}

/**
 * Calls the page. Resolves to the call's result; throws a ManagerError with a
 * message for the side panel. `fatal` is set when every later call would
 * fail the same way.
 * @param {string} call - listClips, queueClip, readJson, writeJson, openRepo, status.
 * @param {object} [args]
 */
export async function managerCall(call, args = {}) {
  let tabId = knownTabId;
  let reply = tabId != null ? await send(tabId, call, args) : null;
  if (!reply || reply.notManager) {
    tabId = await findManagerTab();
    if (tabId == null) {
      const { managerUrl } = await getSettings();
      throw new ManagerError(`Open the audio manager (${managerUrl}) in a tab and sign in to GitHub there.`);
    }
    reply = await send(tabId, call, args);
  }
  if (!reply) throw new ManagerError("The audio manager tab didn't answer. Reload it and try again.");
  if (!reply.ok) {
    throw new ManagerError(reply.error || "The audio manager couldn't do that.", reply.code === "signed_out" || reply.code === "no_access");
  }
  return reply.result;
}

/** Opens the audio manager in a new tab, or focuses the open one. */
export async function openManager() {
  const tabId = await findManagerTab();
  if (tabId != null) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return;
  }
  const { managerUrl } = await getSettings();
  await chrome.tabs.create({ url: managerUrl });
}
