// Keeps a narrator's GitHub token in their own UseMyCloud hub, so they paste
// it once and it follows them to any browser or computer. The value is
// encrypted in the browser (AES-256-GCM, with a key the hub hands to this
// site when it connects); the hub stores only ciphertext. The audio manager
// works without it: pasting a token stays the main way in.
//
// Note: UseMyCloud ties access to this page's origin. On GitHub Pages that is
// https://<owner>.github.io, shared by every Pages site of that account.

import { UseMyCloud } from "./vendor/usemycloud.js";

const COLLECTION = "audio-manager";
const KEY = "github-token";

const MESSAGES = {
  popup_blocked: "Your browser blocked the sign-in window. Allow pop-ups for this page and try again.",
  cancelled: "The cloud's sign-in window was closed before connecting.",
  denied: "You chose not to connect this page to your cloud.",
  hub_not_found: "Couldn't find a cloud with that name. Check it and try again.",
  invalid_hub: "Type your cloud's name, such as alice, or its address.",
  locked: "Connect to your cloud again to unlock the saved token.",
  decrypt_failed: "The token in your cloud couldn't be unlocked. Paste your token again to replace it.",
  encryption_unavailable: "Your cloud can't encrypt data yet, so the token wasn't saved there. Ask its owner to update it.",
  not_connected: "This page isn't connected to your cloud.",
  network: "Couldn't reach your cloud. Check your connection and try again.",
};

/** A plain message for a UseMyCloud error. */
export function vaultMessage(err) {
  if (err?.code === "hub_old_address" && err.message) return err.message;
  if (err?.status === 401) return "Your cloud no longer accepts this page. Connect it again.";
  return MESSAGES[err?.code] || err?.message || "Something went wrong with your cloud.";
}

/**
 * @param {object} [cloud] - A UseMyCloud instance (tests pass a stand-in).
 */
export function createVault(cloud = new UseMyCloud({ scopes: ["data"], encrypt: true })) {
  const store = () => cloud.db.collection(COLLECTION);

  return {
    get connected() {
      return cloud.connected;
    },
    get lastHub() {
      return cloud.lastHub || "";
    },

    /** Opens the hub's sign-in pop-up. Call it straight from a click handler. */
    connect(hub) {
      return cloud.connect(hub || undefined);
    },

    /** @returns {Promise<{ token: string, login: string | null, savedAt: string | null } | null>} */
    async loadToken() {
      const value = await store().get(KEY);
      if (!value || typeof value.token !== "string" || !value.token) return null;
      return { token: value.token, login: value.login || null, savedAt: value.savedAt || null };
    },

    async saveToken(token, login) {
      await store().put(KEY, { token, login: login || null, savedAt: new Date().toISOString() });
    },

    /** Deletes the saved token; nothing saved is not an error. */
    async forgetToken() {
      try {
        await store().delete(KEY);
      } catch (err) {
        if (err?.code !== "not_found") throw err;
      }
    },

    /** Disconnects this browser from the hub (the token stays saved there). */
    disconnect() {
      return cloud.disconnect();
    },

    onChange(fn) {
      cloud.addEventListener("change", fn);
    },
  };
}
