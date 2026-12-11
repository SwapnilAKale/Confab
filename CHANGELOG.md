# Changelog

What changed in each version of Confab, newest first. The layout follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Dates are the dates of each release's commit.

## [Unreleased]

### Added

- **Camera mode** (opt-in, off by default; tray toggle **Camera mode** and `cameraMode` setting). Keeps a dictation (`Ctrl+Shift+8`) or talk-back (`Ctrl+Shift+7`) session open without a 10-minute recording limit, starts the webcam only for the duration of the session, and pastes each accepted piece right away without Enter (ending after 10 minutes with no accepted speech, or on the second hotkey press).
- **Face presence, head-direction and lip-motion gating** using Google MediaPipe Face Landmarker (`blaze_face_short_range.onnx` + `face_landmarks.onnx`, Apache 2.0) run offline through the bundled ONNX Runtime and Windows Media Foundation. Rejects speech when no face is on camera, when turned away beyond ±25° relative to your own facing pose, or when lips are still while another voice or video plays; flushes finished facing pieces early when you look away and trims trailing away-speech past the glance grace.
- **Built-in Camera preview** (tray toggle **Camera preview** and `cameraPreview` setting): non-activating bottom-right overlay during active camera-mode sessions showing mirrored video, face contours, green lip highlight while moving, head-direction arrow, muted indicator, and numbers-only drop/trim diagnostics.
- **Setup & Diagnose support for camera models:** `assets/live-models.json` pins the MediaPipe face models with commit hashes, sizes, SHA-256 checksums, and Apache-2.0 notices so `setup.cmd` downloads and verifies them automatically; Diagnose verifies the face models load and reports recent camera-mode drops, trims, and skipped lip checks (numbers only).

## [0.10.2] - 2026-12-05

### Fixed

- Clicking a setting in the tray no longer erases the `speech` settings (`ttsThreads`, `modelRoot`, `devText`) from `settings.json`. The tray now saves only the setting that was changed.
- A tray click while the **Custom words** or **Voice** window is open no longer undoes what that window saved.
- `settings.json` is saved in one step, so a crash during a save cannot leave half a file. A `settings.json` that starts with a byte-order mark is read correctly.
- Long replies containing non-English characters or symbols no longer arrive with garbled characters.
- If the voice preview in the **Voice** window fails, Confab now says so in a notification instead of doing nothing.
- If the status badge cannot be created, the reason is written to Confab's error output instead of being ignored. Confab carries on without the badge, as before.
- Setup run from a PowerShell 7 window, and updates of a Confab started from one, no longer fail with "`Get-FileHash` is not recognized".

### Changed

- If `settings.json` cannot be read, Confab says so in a notification at start-up and uses the defaults, instead of resetting silently. The unreadable file is kept as `settings.damaged.json` when a setting is next changed.
- An update is refused unless the release publishes a SHA-256 for it, and it is installed only if the download matches.
- The test suite now runs on GitHub before every release, on every push to `main` and on pull requests.
- Documentation: the Cancel / Resume key (**Ctrl+Shift+0**) is described as on by default, along with replay and resume.
- Documentation: this changelog is new and is included in the release download. The developer guide's notes on how voice mode works moved out of the hotkey table into their own section.
- The updater no longer has the GitHub repository name written into it. It gets the address from the app, which reads it from `package.json`, and still refuses any download that is not from that repository's releases.
- For developers: the code is formatted with Prettier (`npm run format`), and the GitHub test run fails if a file is not formatted. Layout only; the code does the same as before.
- For developers: the two largest source files, `src/pc/resident.cjs` and `src/pc/controller.cjs`, are split into smaller files in the same folder. The code was moved, not changed.

## [0.10.1] - 2026-12-04

### Added

- **Read-aloud pronunciations.** The **Custom words…** window has a new list, one per line as `written -> how to say it` (for example `kubectl -> cube control`), that changes how talk-back says a word. Saved changes apply right away.
- **Replay last reply** and **Resume stopped reply** in the tray's **Read-aloud** menu.
- Custom agents can send a reply in pieces as it is written (`reply-chunk` events; `speakChunk` and `createReplyStream` in the Node client), so reading can start before the reply is finished.

### Changed

- The Cancel key is now on by default as **Ctrl+Shift+0** and is called **Cancel / Resume**. Pressing it when there is nothing to cancel continues a reply that was stopped part-way. Set `"hotkeys": {"disarm": "off"}` in `settings.json` to turn it off.

### Fixed

- A paste into a box that changes the text's spacing, quotes or Markdown is recognised as pasted, and Confab waits longer to see the pasted text before deciding.
- The tray's windows no longer freeze ("Not Responding") while they wait for Confab's scripts.

## [0.10.0] - 2026-12-03

### Added

- **Voice…** and **Speed** in the tray's **Read-aloud** menu, and a `tts` setting in `settings.json` (`voice`, `speed` from `0.5` to `2.0`, `silenceScale` from `0.05` to `1.0`).
- Code names in replies are read in a way a listener can follow: `snake_case` and `camelCase` names, command-line flags, dotted names and joined-up package names (like `onnxruntime`) are split into words, and unknown abbreviations are spelled out letter by letter. It can be turned off with `devText` in the `speech` settings.

### Changed

- Read-aloud now uses Piper voices instead of Kokoro: `ljspeech` (US English, the default) or `cori` (UK English).
- When a reply starts with a list, or with a short lead-in ending in a colon followed by a list, the opening that is read includes the first list items, within the usual sentence and character limits.
- Dictation recognises the word "Confab" more reliably.
- Plain dictation no longer loads the speech voice; talk-back and voice mode load it in the background. The default number of speech-synthesis threads (`ttsThreads`) is 4 instead of 6.

## [0.9.2] - 2026-12-02

### Changed

- **Custom words** get a stronger boost than the built-in words. A custom word of five or more letters that dictation splits in two (for example "Swap nil") is joined back together.
- In **Custom words…**, one line can fix several mishearings at once: `wrong 1, wrong 2 -> right`.

### Fixed

- Short dictations: the silence before and after a short clip is trimmed or padded to a small margin, because long silence around a short clip could make speech recognition produce repeated words.
- The self-updater downloads and unpacks the update in a temporary folder, and setup no longer deletes the update copy it is running from.

## [0.9.1] - 2026-12-02

### Added

- **Coding vocabulary for dictation.** Built-in AI, coding and agentic terms (such as Claude Code, agentic workflow, MCP, TypeScript, Supabase) are recognised more reliably, and clear mishearings such as "clawed code" are corrected to "Claude Code". Change it in the `vocabulary` setting.
- **Custom words…** in the tray, to add your own words and fixed corrections (`wrong -> right`).
- **Updates from the tray.** When a new release is out, **Updates → Restart to update** downloads, verifies and installs it in place and restarts Confab, keeping your settings, speech models and connected agents. **Updates → Check for updates…** checks at any time.
- **Restart Confab** in the tray.

### Changed

- The tray menu is grouped into **Read-aloud**, **Shortcuts** and **Updates** submenus. The automatic check is now called **Check for updates automatically**.

## [0.9.0] - 2026-11-29

### Added

- **Voice mode** (**Ctrl+Shift+6**, which was the Cancel key before). Each turn is pasted and sent when you pause, the reply is read aloud, and talking over a reply stops it. Ending voice mode pastes any unfinished words without sending them. Tapping Ctrl+Shift (or **Mute voice mode** in the tray) mutes the microphone. Turns end after 1.2 s of silence in voice mode; dictation keeps 2.2 s.
- In voice mode, a reply stopped by a "hmm" carries on: when the speech that stopped it turns out to be nothing and you are quiet, the reply continues from the start of the sentence it was reading.

### Changed

- The Cancel key has no key by default; it can be set in `settings.json` (`"hotkeys": {"disarm": "Ctrl+Shift+0"}`).
- Talk-back describes code in a few words (for example "Python code, six lines, defining load config and save config.") instead of saying "Code on screen". Short plain commands are read as they are, and an empty reply is silent.
- Connecting Codex now has Codex trust Confab's hooks itself; if that is not possible, the window and setup give the reason and the manual steps. A hook from another Confab copy on the PC is shown as connected through that copy instead of "needs action".
- In voice mode, a chat that the app renames after a send still counts as the same box.

### Fixed

- Speech synthesis is no longer slowed down (about 5 times) by Windows power throttling.

## [0.8.0] - 2026-11-23

The first tagged release. It also contains the work done before it was tagged, summarised briefly below from the project history.

### Added

- Releases are published on GitHub as `Confab-vX.Y.Z.zip`, which is now the recommended download.
- An optional daily update check: Confab checks GitHub once a day for a newer release (fetching only a static version file and sending no personal data), notifies you once, and shows **Update available** in the tray. Untick **Check for updates** in the tray, or set `checkUpdates` to `false`, to stay fully offline after setup.
- **Read full reply** in the tray (off by default), saved as `fullReply`.
- Before this release: one-command setup, agent connections from the tray, uninstall and **Diagnose…**; dictation into terminal windows goes to the clipboard instead of being pasted (the terminal panels inside VS Code and Cursor get the paste).

### Changed

- A dictation can last up to 10 minutes instead of 2, and stops at the limit with three falling tones.
- Speech models download only from pinned commits, and setup keeps its window open and shows why it stopped.
- Connect agents finds Claude Code inside the Claude desktop app, or wherever it is running.
- The app was renamed from Local Voice to Confab, with a new icon, and licensed under MIT.

### Fixed

- New installs no longer fail at the Parakeet speech-model download after its archive was replaced upstream.
- Setup no longer fails on Windows git checkouts that converted a notice file to CRLF line endings.
- The service accepts requests that start with a byte-order mark.
