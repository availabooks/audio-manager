import { DEFAULT_SETTINGS, getSettings, setSettings } from "../background/settings.js";

const fields = [...document.querySelectorAll("[data-key]")];

function getKey(object, key) {
  return key.split(".").reduce((current, part) => current?.[part], object);
}

function setKey(object, key, value) {
  const parts = key.split(".");
  const last = parts.pop();
  const target = parts.reduce((current, part) => (current[part] ??= {}), object);
  target[last] = value;
}

function fill(settings) {
  for (const field of fields) {
    field.value = getKey(settings, field.dataset.key) ?? "";
  }
}

function showStatus(text, isError = false) {
  const status = document.getElementById("status");
  status.textContent = text;
  status.style.color = isError ? "#b00020" : "#2e7d32";
}

document.getElementById("save-btn").addEventListener("click", async () => {
  const next = {};
  for (const field of fields) {
    const value = field.type === "number" ? Number(field.value) : field.value.trim();
    setKey(next, field.dataset.key, value);
  }
  for (const key of ["generate.headers", "poll.headers", "voices.headers"]) {
    const text = getKey(next, key);
    if (!text) continue;
    try {
      // Placeholders may sit inside strings only, so the template must parse as JSON.
      JSON.parse(text);
    } catch (err) {
      showStatus(`${key} isn't valid JSON: ${err.message}`, true);
      return;
    }
  }
  next.origin = next.origin.replace(/\/+$/, "");
  if (next.managerUrl && !next.managerUrl.endsWith("/")) next.managerUrl += "/";
  await setSettings(next);
  showStatus("Saved.");
});

document.getElementById("reset-btn").addEventListener("click", async () => {
  if (!confirm("Replace every setting with the defaults?")) return;
  fill(await setSettings(DEFAULT_SETTINGS));
  showStatus("Reset.");
});

document.getElementById("grant-btn").addEventListener("click", async () => {
  const status = document.getElementById("grant-status");
  let origin;
  try {
    origin = new URL(document.getElementById("grant-origin").value.trim()).origin;
  } catch {
    status.textContent = "Enter a full origin, e.g. https://cdn.example.com";
    return;
  }
  const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
  status.textContent = granted ? `Access granted to ${origin}.` : "Not granted.";
});

fill(await getSettings());
