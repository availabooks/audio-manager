// Runs on the audio manager page (this repository's index.html on GitHub
// Pages). Relays the background's calls to the page with window.postMessage
// and sends back its answers. The page holds the GitHub sign-in and does the
// committing; the extension never sees the token.
//
// Protocol (see js/app.js, "The extension bridge"):
//   to the page:    { channel, direction: "to-page", id, call, args }
//   from the page:  { channel, direction: "to-extension", id, ok, result | error, code }

(() => {
  if (window.__availabooksAudioBridge) return;
  window.__availabooksAudioBridge = true;

  const CHANNEL = "availabooks-audio";
  const CALL_TIMEOUT_MS = 120000; // a JSON write is a whole commit; give it time
  const isManager = () => Boolean(document.querySelector('meta[name="availabooks-audio-manager"]'));

  const waiting = new Map();
  let nextId = 1;

  function callPage(call, args) {
    return new Promise((resolve) => {
      const id = `${Date.now()}-${nextId++}`;
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve({ ok: false, error: "The audio manager page didn't answer. Reload it and try again." });
      }, CALL_TIMEOUT_MS);
      waiting.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      window.postMessage({ channel: CHANNEL, direction: "to-page", id, call, args }, location.origin);
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const message = event.data;
    if (!message || message.channel !== CHANNEL || message.direction !== "to-extension") return;
    if (message.type === "page-ready") {
      hello();
      return;
    }
    const done = waiting.get(message.id);
    if (done) {
      waiting.delete(message.id);
      done({ ok: message.ok, result: message.result, error: message.error, code: message.code });
    }
  });

  function hello() {
    if (isManager()) callPage("hello", { version: chrome.runtime.getManifest().version });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "AUDIO_MANAGER_CALL") return undefined;
    if (!isManager()) {
      sendResponse({ ok: false, notManager: true, error: "Not the audio manager page." });
      return undefined;
    }
    callPage(message.call, message.args).then(sendResponse);
    return true;
  });

  hello();
})();
