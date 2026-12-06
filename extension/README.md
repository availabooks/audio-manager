# Availabooks VoiceWave Narration (Chrome extension)

Narrates a **whole Availabooks book** with [VoiceWave](https://voicewave.ai). It reads the text from the book's
**beta** (`<owner>.github.io/<repo>/`) and hands every clip to the **Availabooks Audio Manager** (this repository's
GitHub Pages app), which commits it to the book repository's `audio` branch. It uses **two voices**:

| Voice | Reads |
| --- | --- |
| Heading | Headings (H1–H6), note/tip/term/caution/review callouts, learning objectives |
| Body | Everything else, including figure captions |

The split matches edge-tts's `narrationRoleFor` in `tools/author/core/narration.js`, so every narration path divides
the voices the same way.

This replaces `tools/voicewave-extension`, which uploaded to app.availabooks.org. The VoiceWave side is unchanged.
What changed:

| | Old extension | This one |
| --- | --- | --- |
| Book text from | availabooks.org | the book's beta (availabooks.org still works) |
| Clips saved to | app.availabooks.org (R2), through an availabooks.org tab | the book repo's `audio` branch, through the audio manager tab |
| Sign-in | Availabooks account with publish access | GitHub token with push access, in the audio manager |
| Which clips exist | one HTTP check per clip | one listing of the `audio` branch |
| Voices, speed, notes | app R2 | `narration.json` on the `audio` branch |
| Pronunciation list | one list for every book, in app R2 | one list per book, `pronunciations.json` on the `audio` branch |

A book with no `narration.json` or `pronunciations.json` yet is offered what the old service had saved (read once
from app.availabooks.org). The first save stores it in the branch.

## Install (unpacked)

1. `chrome://extensions` → **Developer mode** → **Load unpacked** → select this folder.
2. Pin it. Clicking the icon opens the side panel.

If you had the old extension installed, remove it or turn it off: both open a side panel from the toolbar.

## Use

1. Open three tabs:
   - any chapter of the book's **beta**;
   - **VoiceWave**, logged in;
   - the **audio manager** (`https://availabooks.github.io/audio-manager/`), signed in to GitHub. The side panel's
     **Open the audio manager** button opens it, and shows a green dot once it is signed in.
2. Either press **Open the book** on the book in the audio manager, which opens its beta and loads it here with the
   repository already set, or, in the side panel, press **Load this book**. It reads `book.json` and every chapter from the beta, works out the
   repository from the beta's address (or from availabooks.org's `catalog.json`), and asks the audio manager which
   clips exist. Clips that don't exist yet are selected. If the repository is wrong or unknown, type it as `owner/repo`
   and press **Set**.
3. Pick the **heading** and **body** voices. **Load VoiceWave's voices** fills the pickers, and **▶** plays a short sample
   in that voice (this uses VoiceWave credits). **Speed** (blank uses the Options page's) and **Notes** belong to the
   book too. All four are saved to the book's `narration.json` as soon as one changes, and Start saves first.
4. Adjust the selection: **Missing / All / None / Headings / Body**, a chapter's checkbox, or individual items inside
   an expanded chapter. To change a voice for clips that already exist, select them (for example **Headings**) and
   press Start. After fixing how a word is pronounced, type it in the phrase box and click **Select clips with it**.
5. **Start.** It works through the book in order, one clip at a time, with the delay set on the Options page. Each clip
   is marked **done** once the audio manager has it. The manager commits them in batches (every 20 seconds or 25
   clips). The panel shows progress and an estimate of the time left, and beeps when a clip fails.

A run is resumable. Each item's status is saved as it changes, so if Chrome suspends the extension, or you press Pause,
pressing **Start** again carries on from the next unfinished clip. The run stops by itself on errors the next clip
would hit too: logged out of VoiceWave, the audio manager closed or signed out, or no push access to the repository.
Other failures are marked and skipped, and **Retry failed** queues them again.

Text repeated in the book (a "Key Terms" heading in every chapter, for example) has the same clip id, so it is made
once per run and reused.

The **▶** link beside a clip opens it from `raw.githubusercontent.com` once it is committed, which works for public
repositories. For a private repository, play it in the audio manager.

New clips reach readers when the beta is built again (push the `beta` branch) and, on availabooks.org, at the next
publish.

## How clips are made

VoiceWave's generate request was captured on 2026-11-14 and is the default (`background/settings.js`):
`POST https://space.voicewave.ai/tts` with a JSON body, and the `X-XSRF-TOKEN` header read from the `XSRF-TOKEN`
cookie (VoiceWave is a Laravel app). The response is the clip itself, except for long text. Then it is
`{"async":true,"job_uuid":"…"}`, and the extension polls `/tts/history` (as VoiceWave's page does) until the entry
with that uuid has a `public_url`, and downloads the clip from there (`*.linodeobjects.com`). VoiceWave names its
files `.wav`, but they are MP3, so they are saved unchanged. `background/audio.js` stops with a clear error if that
ever changes. The audio manager checks every clip is MP3 again before queuing it.

To keep clips from sounding cut off (`generateClip` in `background/voicewave.js`):

- Text without closing punctuation, such as a heading, gets a period, because voices tend to swallow the last word
  otherwise. The clip id still comes from the page's text.
- The book's **pronunciation list** (the side panel's Pronunciations section) is applied first. Each written form,
  such as `&c`, is sent as its spoken form, such as "et cetera". Matching is exact (capitals included), longest form
  first, and a form that starts or ends with a letter or digit isn't matched inside a longer word. A run reloads the
  list at most once a minute, so a saved change reaches the next clips. After changing a row, **Find** selects the
  clips that contain it. Press **Start** to record them again.
- Years are sent as words ("1776" → "seventeen seventy-six", "1770s" → "seventeen seventies", "1776–1783" → "… to
  …"), because VoiceWave stumbles on them (`yearsAsWords`). Amounts such as `1,776`, `$1776` or `1776.5` are left
  alone.
- Half a second of silence is added to the end of every clip, because VoiceWave leaves only about 0.1 s after the last
  word and some players drop the final frame (`padMp3` in `background/audio.js`). A part of a long paragraph with
  another part after it gets a quarter of a second, the length of a pause between sentences.
- A paragraph longer than 120 words is narrated in parts, each a run of whole sentences in its own
  `<span class="audio-chunk" data-audio-id>` (`wrapAudioChunks` in `tools/author/core/html.js`). Each part is its own
  clip.
- A clip with more than 5 words a second (at speed 1) is missing words. It is made once more, then marked failed.

The voice list is `GET https://space.voicewave.ai/voices`. `listVoices` finds the list and the id field by itself. If
that fails, the error shows the start of the response, and the path and fields can be set on the Options page.

## Capturing VoiceWave's requests

If VoiceWave changes its requests:

1. Log in to VoiceWave and open DevTools → **Network**. Tick **Preserve log** and filter to **Fetch/XHR**.
2. Generate one short clip.
3. Find the request that starts the generation, which is usually a POST containing your text. Right-click it →
   **Copy → Copy as fetch**. Also copy any request that then repeats while the clip is being made (polling), the
   request that downloads the audio, and the request that lists voices.
4. Fill those in on the extension's **Options** page, or give them to Claude to update the defaults in
   `background/settings.js`.

**The copies contain your session cookies or token.** Keep them out of the repo, and delete them once the settings
are filled in. The extension itself never stores them: it sends requests from your open VoiceWave tab, so your
existing login goes along. If the page sends a token from `localStorage`, or a CSRF token from a `<meta>` tag, in a
header, use a `{{localStorage.KEY}}` or `{{meta.NAME}}` placeholder instead of pasting the value.

## Files

- `background/worker.js`: loads the book, runs the queue (Start, Pause, Retry), and handles selection.
- `background/manager.js`: finds the audio manager tab and calls it.
- `content/managerBridge.js`: runs in the audio manager tab and relays calls to the page.
- `content/extractBook.js`: reads `book.json` and every chapter's `#audio-manifest`, and works out the repository. The
  text rules are copied from `tools/narration-extension/content/extract.js`, and the voice rule from `narration.js`.
  Keep all three in sync.
- `background/voicewave.js`: sends VoiceWave's requests from its tab, with polling, download, retry and backoff.
- `background/bookNarration.js`: loads and saves the book's voices, speed and notes (`narration.json`).
- `background/pronunciations.js`: loads, saves and applies the book's pronunciation list (`pronunciations.json`).
- `background/settings.js`: the request templates and the audio manager's address (Options page).
- `background/audio.js`: checks each clip is MP3, pads it, and measures it.
- `background/state.js`: the saved job (one book).
- `sidepanel/`, `options/`: the UI.

**Not yet tested in Chrome.**
