# Availabooks Audio Manager

Records narration for Availabooks books and saves it to each book's GitHub repository, in its `audio` branch:
`<id>.mp3` clips plus `clips.json`, the same layout the authoring tools use (`tools/author/core/audioBranch.js`).
availabooks.org copies that branch to `audio.availabooks.org` at each publish, and a book's beta serves it from GitHub
Pages after its next build.

This repo has two parts:

| Part | Where | What it does |
| --- | --- | --- |
| **The audio manager** | `index.html`, `js/`, `css/`, served by GitHub Pages | Signs in to GitHub with a token, lists the books you can push to, shows each book's clips, takes MP3 uploads, and commits clips to the `audio` branch. |
| **The VoiceWave Narration extension** | `extension/` | Reads every chapter of a book from its beta, makes each clip in VoiceWave, and hands it to the audio manager to commit. Replaces `tools/voicewave-extension`. |

## The three tabs

Narrating a book takes three tabs, open side by side, plus the extension's side panel:

1. **The book's beta**, `https://<owner>.github.io/<repo>/`: any chapter. The extension reads the whole book's text and
   clip ids from it.
2. **VoiceWave**, `https://space.voicewave.ai`, logged in. The extension sends VoiceWave's own requests from this tab,
   so your login goes along.
3. **The audio manager**, `https://availabooks.github.io/audio-manager/`, signed in to GitHub. Each finished clip is
   sent here, kept in the browser (IndexedDB) and committed to the book's `audio` branch in batches: every 20 seconds,
   or every 25 clips. A clip waiting to be committed survives a reload or a closed tab: it is committed the next time
   the page is open and signed in.

```
 beta tab ──text──▶ extension ──text──▶ VoiceWave tab
                       │  ◀────MP3────────┘
                       └──MP3──▶ audio manager tab ──commit──▶ github.com/<owner>/<repo> (audio branch)
```

## Using the audio manager on its own

1. Open the audio manager and sign in with a GitHub token (the page explains how to make one). A **fine-grained
   token** needs access to the book repositories and **Contents: Read and write**. A classic token needs `repo`. The
   token is kept in this browser only (or this tab only, with "Remember on this device" off), and is sent only to
   `api.github.com`.
2. Pick a book. The list shows repositories you can push to; "Only repositories with a config.json" hides ones that
   aren't books.
3. You can:
   - **Upload clips**: drop MP3 files named `<clip id>.mp3`. Other names are asked about one at a time. A clip that
     already exists is replaced.
   - **Play** any clip, including clips in private repositories.
   - **Delete** clips: select them and press **Delete selected** (one commit).
   - Watch the **Waiting to commit** queue, and press **Commit now** to skip the wait.
   - **Open the book**: opens the book's beta in another tab (or switches to it if it's open). With the extension
     installed, it also loads the book in the extension's side panel, with this repository already set, so narrating
     starts from here.

### Keeping your token in UseMyCloud

If you have a [UseMyCloud](https://usemycloud.org) hub (free, about 3 minutes to set up), the audio manager can keep your
GitHub token there, so you paste it once and every other browser or computer signs in by connecting your cloud.

- **Saving it:** after you sign in by pasting, press **Connect & save** on the banner. Or connect your cloud first on the
  sign-in card; a token pasted while it's connected is saved there.
- **Signing in elsewhere:** on the sign-in card, type your cloud's name and press **Connect my cloud**. Later visits in
  that browser sign in by themselves.
- **Where it lives:** the token is encrypted in the browser before it's sent, with a key your hub gives this page when it
  connects, so the hub stores only ciphertext. It never goes to the Availabooks owner's cloud. While you use the page, it
  is read from your cloud into memory, not saved in the browser's storage.
- **What it doesn't protect against:** the UseMyCloud session (with its key) is kept in this browser like any sign-in,
  so the gain is not having to paste the token again, not extra protection on a computer someone else uses. Access is
  tied to the page's origin, `https://availabooks.github.io`, which every GitHub Pages site of that account shares,
  including the book betas. That's the same exposure a pasted token kept in this browser already has.
- **When the token stops working** (it expired or was revoked), the page asks for a new one, which replaces the old
  one in your cloud.
- **Removing it:** **Sign out → Sign out and delete the token from my cloud**. Plain **Sign out on this device**
  disconnects this browser and leaves the token saved for your other devices.

The SDK is vendored at `js/vendor/usemycloud.js` (version 0.3.0) rather than loaded from usemycloud.org, so the code
running next to the token only changes after someone reviews an update. `js/vault.js` wraps it.

Every change is one commit made with GitHub's Git Data API. If someone else pushed to the branch in the meantime, the
commit is rebuilt on top of theirs, so no one's clips are lost. A book without an `audio` branch gets one with its first
clip.

## Installing the extension

1. `chrome://extensions` → turn on **Developer mode** → **Load unpacked** → choose this repo's `extension` folder.
2. Pin it, then click its icon to open the side panel.

There's no server change to make: the old extension needed its id added to the app Worker's `CORS_ORIGINS`, but this one
doesn't talk to app.availabooks.org at all, except to read the old narration settings once (see below).

See [extension/README.md](extension/README.md) for how a run works, the VoiceWave request settings, and how pronunciations
and voices are stored.

## Hosting on GitHub Pages

1. Push this repo to GitHub as `availabooks/audio-manager`.
2. **Settings → Pages → Build and deployment → Source: Deploy from a branch**, branch `main`, folder `/ (root)`.
3. The page is then at `https://availabooks.github.io/audio-manager/`. That is the address the extension expects by
   default. Under another owner, or another repository name, change **Audio manager address** on the extension's Options
   page. The extension finds the page by that address, or by `/audio-manager` in the path.

There is no server and nothing to build: the page is plain HTML and ES modules that GitHub Pages hosts as they are,
and everything runs in the narrator's browser. To try a change, push it and open the Pages site (it updates a minute or
so after each push to `main`).

## Working on it

```bash
npm test          # the commit logic and the token vault, against stand-ins for GitHub and UseMyCloud
```

| File | What it holds |
| --- | --- |
| `js/github.js` | GitHub calls: listing repositories, reading the `audio` branch, committing clips and JSON files. |
| `js/queue.js` | Clips waiting to be committed (IndexedDB). |
| `js/mp3.js` | Checks an upload is MP3 and measures it. |
| `js/vault.js`, `js/vendor/usemycloud.js` | Keeping the token in the narrator's own UseMyCloud hub. |
| `js/app.js` | The page, the commit loop, and the bridge the extension calls. |
| `extension/` | The Chrome extension (its own README). |
| `tests/` | `node --test` tests. |

### The bridge

The extension's `content/managerBridge.js` runs in the audio manager tab and relays calls with `window.postMessage`
(channel `availabooks-audio`). The page answers these calls:

| Call | Does |
| --- | --- |
| *(page → extension)* `loadBook { repo, url }` | **Open the book**: the extension opens or reuses the beta's tab and loads the book with that repository. The page sends `{ direction: "to-extension", type: "extension-call", id, call, args }`; the answer comes back with `direction: "reply-to-page"`. |
| `hello`, `status` | Says whether the page is signed in, as whom, which book is open, and how many clips are waiting. |
| `openRepo { repo }` | Opens that book on the page. |
| `listClips { repo }` | Every clip id the book has, committed or waiting. |
| `queueClip { repo, id, base64, ms }` | Adds a clip to the commit queue (checked to be MP3). |
| `readJson`, `writeJson { repo, name, data, version }` | `narration.json` and `pronunciations.json` on the `audio` branch. `version` is the file's blob sha; a write from an older version is refused, and the newer file is returned. |

The page keeps the GitHub token. The extension never sees it.
