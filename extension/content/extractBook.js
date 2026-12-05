// Runs on a book's beta (https://<owner>.github.io/<repo>/, its repository's
// GitHub Pages site) and on https://availabooks.org/*. On EXTRACT_BOOK it reads the
// whole book that the current page belongs to: <site>/<slug>/book.json for
// the chapter list, then every chapter's HTML for its #audio-manifest. The
// open page only tells us which book; which chapter is open doesn't matter.
//
// Text rules (narrationTextFor and helpers) are copied from
// ../../narration-extension/content/extract.js, and the voice rule
// (narrationRoleFor) is a DOM port of tools/author/core/narration.js's.
// Keep all three in sync so every narration path reads text the same way
// and splits voices the same way.

const CALLOUT_LABELS = {
  note: "Note: ",
  tip: "Tip: ",
  term: "Term: ",
  caution: "Caution: ",
  review: "Review: ",
};

const OBJECTIVES_LABEL = "After completing this lesson, the successful student will be able to: ";

const PARAGRAPH_TAGS = new Set(["P", "LI", "H1", "H2", "H3", "H4", "H5", "H6"]);

// Read by the heading voice; everything else (including figure captions) is
// read by the body voice. Same sets as narration.js's HEADING_TAGS and
// HEADING_VOICE_CLASSES.
const HEADING_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);
const HEADING_VOICE_CLASSES = new Set([...Object.keys(CALLOUT_LABELS), "learning"]);

// "/audio/<audioSlug>/<id>.mp3" — the clip namespace is the book's folder
// name at build time, which needn't match the URL slug.
const AUDIO_SRC_PATTERN = /^\/audio\/([^/]+)\/[^/]+\.mp3$/;

// Chapter pages fetched at once.
const CHAPTER_FETCH_CONCURRENCY = 4;

function collectParagraphs(node, out) {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent.trim();
    if (text) out.push(text);
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return;
  }
  // A long paragraph narrated in parts: each part is one run of text.
  if (PARAGRAPH_TAGS.has(node.tagName) || node.classList.contains("audio-chunk")) {
    const text = node.textContent.replace(/\s+/g, " ").trim();
    if (text) out.push(text);
    return;
  }
  for (const child of node.childNodes) {
    collectParagraphs(child, out);
  }
}

/**
 * An element's narration text: footnote markers removed, CSS-only callout
 * and objectives labels put back as real text, each inner block its own
 * paragraph. See extract.js for the reasoning behind each step.
 * @param {Element} el - An element of a DOMParser document (never the live page).
 */
function narrationTextFor(el) {
  const doc = el.ownerDocument;
  const clone = el.cloneNode(true);
  clone.querySelectorAll(".footnote-ref").forEach((ref) => ref.remove());

  const paragraphs = [];
  const sectionNumberEl = clone.querySelector(".header-section-number");
  if (sectionNumberEl) {
    const numberText = sectionNumberEl.textContent.trim();
    sectionNumberEl.remove();
    if (numberText) {
      paragraphs.push(numberText);
    }
  }

  for (const [className, label] of Object.entries(CALLOUT_LABELS)) {
    if (clone.classList.contains(className)) {
      const firstParagraph = clone.querySelector("blockquote p:first-child");
      if (firstParagraph) {
        firstParagraph.prepend(doc.createTextNode(label));
      }
    }
  }

  const objectivesEl = clone.querySelector(".objectives");
  if (objectivesEl) {
    objectivesEl.prepend(doc.createTextNode(OBJECTIVES_LABEL));
  }

  collectParagraphs(clone, paragraphs);
  return paragraphs.length > 0 ? paragraphs.join("\n\n") : clone.textContent.trim().replace(/\s+/g, " ");
}

/**
 * Which voice reads `el`: "heading" or "body".
 * @param {Element} el
 */
function narrationRoleFor(el) {
  if (HEADING_TAGS.has(el.tagName)) {
    return "heading";
  }
  for (const className of HEADING_VOICE_CLASSES) {
    if (el.classList.contains(className)) {
      return "heading";
    }
  }
  return "body";
}

/**
 * One chapter's narratable elements, in manifest order.
 * @param {string} baseUrl - e.g. "https://availabooks.org/interpretation"
 * @param {string} href - Chapter href from book.json, e.g. "1.html".
 * @returns {Promise<{ audioSlug: string | null, items: { id: string, text: string, role: "heading" | "body", midParagraph: boolean }[] }>}
 */
async function fetchChapterItems(baseUrl, href) {
  const url = `${baseUrl}/${href}`;
  // One retry, so a single dropped connection doesn't fail a whole-book load.
  const response = await fetch(url, { cache: "no-cache" }).catch(() =>
    new Promise((resolve) => setTimeout(resolve, 1500)).then(() => fetch(url, { cache: "no-cache" })),
  );
  if (!response.ok) {
    throw new Error(`Could not load ${url} (HTTP ${response.status}).`);
  }
  const doc = new DOMParser().parseFromString(await response.text(), "text/html");

  const manifestEl = doc.getElementById("audio-manifest");
  if (!manifestEl) {
    return { audioSlug: null, items: [] };
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestEl.textContent);
  } catch (err) {
    throw new Error(`${url} has an unparseable audio manifest: ${err.message}`);
  }
  if (!Array.isArray(manifest)) {
    return { audioSlug: null, items: [] };
  }

  const srcMatch = manifest.length ? AUDIO_SRC_PATTERN.exec(manifest[0].src || "") : null;
  const items = manifest.map(({ id }) => {
    const el = doc.querySelector(`[data-audio-id="${CSS.escape(id)}"]`);
    return {
      id,
      text: el ? narrationTextFor(el) : "",
      role: el ? narrationRoleFor(el) : "body",
      // One part of a long paragraph, with more of it to come.
      midParagraph: Boolean(el && el.classList.contains("audio-chunk") &&
        el.nextElementSibling && el.nextElementSibling.classList.contains("audio-chunk")),
    };
  });
  return { audioSlug: srcMatch ? srcMatch[1] : null, items };
}

/**
 * Folders that might hold the current page's book.json, nearest first,
 * without a trailing slash. For "/js/2e/3.html" or "/js/2e/3" (the site
 * serves chapters without ".html"): "/js/2e/3", "/js/2e", "/js". A book with
 * several versions has a book.json per version folder, so the nearest one
 * that exists wins.
 * @param {string} pathname
 */
function bookSitePathCandidates(pathname) {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length && /\.[a-z0-9]+$/i.test(segments[segments.length - 1])) {
    segments.pop(); // a page such as "3.html" or "index.html"
  }
  const candidates = [];
  for (let length = segments.length; length > 0; length--) {
    candidates.push(`/${segments.slice(0, length).join("/")}`);
  }
  return candidates;
}

/**
 * The nearest book.json above the current page. A missing one can come back
 * as the site's HTML page with status 200, so only a JSON response counts.
 * @returns {Promise<{ sitePath: string, book: any } | null>}
 */
async function findBook() {
  for (const sitePath of bookSitePathCandidates(location.pathname)) {
    const response = await fetch(`${location.origin}${sitePath}/book.json`, { cache: "no-cache" });
    if (!response.ok || !(response.headers.get("content-type") || "").includes("json")) {
      continue;
    }
    try {
      return { sitePath, book: await response.json() };
    } catch {
      // not JSON after all; try the folder above
    }
  }
  return null;
}

/**
 * The GitHub repository (owner/repo) the book comes from, whose audio branch
 * holds its clips. A beta at <owner>.github.io/<repo>/ says so in its
 * address; on availabooks.org, the site's catalog.json lists each book's
 * repository. Null when neither works (the side panel then asks).
 * @param {string} slug - The first path segment.
 */
async function repositoryFor(slug) {
  const pages = /^([a-z0-9-]+)\.github\.io$/i.exec(location.hostname);
  if (pages) return `${pages[1]}/${slug}`;
  try {
    const response = await fetch(`${location.origin}/catalog.json`, { cache: "no-cache" });
    if (!response.ok) return null;
    const catalog = await response.json();
    const books = Array.isArray(catalog) ? catalog : catalog.books || [];
    return books.find((book) => book.slug === slug)?.repository || null;
  } catch {
    return null;
  }
}

/**
 * The whole book the current page belongs to.
 */
async function extractBook() {
  const found = await findBook();
  if (!found) {
    return { ok: false, error: "Couldn't find this book's book.json. Open a chapter of the book's beta (<owner>.github.io/<repo>/)." };
  }
  const { sitePath, book } = found;
  const slug = sitePath.split("/").filter(Boolean)[0];
  const baseUrl = `${location.origin}${sitePath}`;

  const chapterList = Array.isArray(book.chapters) ? book.chapters : [];
  if (chapterList.length === 0) {
    return { ok: false, error: `${slug}/book.json lists no chapters.` };
  }

  const chapters = new Array(chapterList.length);
  let next = 0;
  async function worker() {
    while (next < chapterList.length) {
      const index = next++;
      const entry = chapterList[index];
      const page = await fetchChapterItems(baseUrl, entry.href);
      chapters[index] = {
        href: entry.href,
        label: entry.label || entry.href,
        title: entry.text || entry.href,
        audioSlug: page.audioSlug,
        items: page.items,
      };
    }
  }
  await Promise.all(Array.from({ length: CHAPTER_FETCH_CONCURRENCY }, worker));

  const audioSlug = chapters.find((chapter) => chapter.audioSlug)?.audioSlug || null;
  if (!audioSlug) {
    return {
      ok: false,
      error: "No chapter of this book has an audio manifest. Is audioEnabled on in config.json, and has the beta been built since?",
    };
  }

  return {
    ok: true,
    slug,
    audioSlug,
    repository: await repositoryFor(slug),
    bookTitle: book.title || document.title,
    url: location.href,
    chapters: chapters.map(({ audioSlug: _ignored, ...chapter }) => chapter),
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "AVAILABOOKS_EXTRACT_BOOK") {
    return undefined;
  }
  extractBook()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
  return true; // async response
});
