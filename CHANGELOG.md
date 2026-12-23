# Changelog

What changed in each version of Confab, newest first. The layout follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Dates are the dates of each release's commit.

## [1.4.0] - 2026-12-23

### Added

- **Switchable English & Portuguese support (including Portuguese + English tech-term code-switching):**
  - **Tray Language menu & Manage languages… dialog:** Switch between English (`en`) and Portuguese (`pt`) from the tray menu; switching syncs the active STT model, default TTS voice, and read-aloud normalizer automatically.
  - **Shared multilingual STT pack (`Parakeet TDT 0.6B v3`, int8):** Downloaded on demand and verified by exact byte size and SHA-256 against pinned Hugging Face commits in `assets/live-models.json`. Keeps BPE hotword boosting (`modified_beam_search`) for English coding/AI terms and is structured as a reusable `parakeet-tdt-v3` pack for future European languages. Default `setup.cmd` remains lean for English-only users.
  - **Brazilian (`faber`, `pt_BR`) and European (`tugao`, `pt_PT`) Portuguese Piper TTS voices (CC0 / Public Domain):** Downloaded alongside Portuguese on demand, sharing `espeak-ng-data` from `vits-piper-en_US-ljspeech-high`, and selectable anytime in **Read-aloud → Voice…**.
  - **On-demand language removal with confirmation:** Remove optional language packs from **Manage languages…** (or `node scripts/language.cjs remove <id>`) with a confirmation dialog; automatically switches back to English and unloads workers first if active, frees disk space, and keeps shared STT packs intact if another installed language still needs them.
  - **Portuguese-safe read-aloud pipeline:** `spoken-normalizer.cjs` and `reply-text.cjs` avoid English number, date, currency, slash, unit, and placeholder rewrites for non-English replies.

## [1.3.1] - 2026-12-18

### Added

- **Optional latency log** for troubleshooting: set the environment variable `CONFAB_TIMING=1` before starting Confab and each dictation writes one line of stage timings (no dictated text) to `resident.log` in `%LOCALAPPDATA%\Confab\resident`. Off unless you set it.


### Changed

- **Faster paste after dictation:** the text is pasted as soon as it is recognized and you have let go of the hotkey, instead of always waiting at least 800 ms after you stop. When you haven't pressed a key since letting go, Confab also skips its short wait to check that you aren't typing. A typical dictation now lands about 0.6 s after you stop instead of about 1.2 s.
- **Sharper status badge:** on displays scaled above 100% the badge near the pointer is drawn at the screen's own resolution instead of being stretched by Windows, so its text is crisp. Its font, size and position are unchanged.

### Fixed

- The status badge could turn into a black box with its text squeezed together after Confab had been running for a while. It now always shows as a rounded pill at the right size.
## [1.3.0] - 2026-12-16

### Added

- **Prompt Engineering Mode (opt-in, off by default; `Ctrl+Shift+9`):** Speak naturally, apply custom vocabulary fixes, and rewrite your dictated thoughts into a clean prompt before pasting using your own API key (BYOK) with **Google Gemini**, **OpenAI**, or **Anthropic Claude**. Nothing leaves your PC unless you enable Prompt mode and add an API key.
- **Prompt mode tray window (`Prompt mode…`):** Connect with your API key, automatically save validated keys on Connect or Test, see filled password dots when a key is loaded, choose from a filtered best-first model dropdown tagged with `[Recommended]`, `[Frontier]`, `[Fast]`, and `[Not recommended]`, and get 4-tier color guidance naming the best model available on your key.
- **Persistent API key storage & clean uninstall:** API keys are stored separately from `settings.json` in `prompt-auth.json` (atomic writes) and backed up in Windows Credential Manager (`Confab:prompt:*`) so they survive updates and re-running `setup.cmd`; `uninstall.ps1` removes all `Confab:prompt:*` entries from Windows Credential Manager when Confab is uninstalled.
- **Multiline & markdown paste verification:** Rich-text chat boxes that normalize blank lines or auto-format markdown bullets/inline code still verify cleanly after pasting Prompt mode output.

### Changed

- Release archives (`scripts/package-release.cjs`) and user installs (`scripts/setup.ps1`) now exclude dev/benchmark/release helper scripts and nested `test/` folders so only runtime files are shipped to users.

## [1.2.1] - 2026-12-15

### Changed

- On speakers with **Speaker mode (prevent echo)** off, voice mode no longer stops listening by itself while a reply plays when it cannot tell the reply's echo from your voice. Talking still interrupts the reply, though the reply's echo can interrupt it too. The badge shows **♪ Speaking — to stop echoes, switch on Speaker mode**, and a notification says the same once per voice mode session.
- The camera preview is labelled **◆ Voice mode** in voice mode, instead of **◆ Talk-back**.

### Removed

- The head-direction arrow on the nose in the camera preview.

## [1.2.0] - 2026-12-15

### Added

- **Camera mode covers voice mode** (the same **Camera mode** tick; no separate setting). In voice mode (**Ctrl+Shift+6**) speech is sent only while you face the screen with your lips moving, the same rule as camera dictation; speech while you look away, or while your lips don't move, is not sent. If you turn away and keep talking, what you said while facing the screen is sent at the first half-second break in the talking, not after the usual 1.2 s pause. Only your voice while you face the screen with your lips moving interrupts a reply (it may stop up to about half a second later than without the camera); with **Speaker mode (prevent echo)** ticked nothing interrupts, as before. Voice mode ends after 10 minutes without anything sent, and ends with a notification if the camera fails. With Camera mode off, voice mode is unchanged.

## [1.1.0] - 2026-12-12

### Added

- **Camera mode** (opt-in, off by default; tray toggle **Camera mode** and `cameraMode` setting). Keeps a dictation (`Ctrl+Shift+8`) or talk-back (`Ctrl+Shift+7`) session open without a 10-minute recording limit, starts the webcam only for the duration of the session, and pastes each accepted piece right away without Enter (ending after 10 minutes with no accepted speech, or on the second hotkey press). A talk-back reply is read aloud while the session stays open; with **Speaker mode (prevent echo)** ticked the microphone is muted while it plays, and with it unticked (earphones) dictation goes on over the reply. **Ctrl+Shift+0** never ends a camera session: it stops a reply, discards what is not pasted yet, or resumes a stopped reply.
- **Face presence, head-direction and lip-motion gating** using Google MediaPipe Face Landmarker (`blaze_face_short_range.onnx` + `face_landmarks.onnx`, Apache 2.0) run offline through the bundled ONNX Runtime and Windows Media Foundation. Rejects speech when no face is on camera, when turned away beyond ±25° relative to your own facing pose, or when lips are still while another voice or video plays; flushes finished facing pieces early when you look away and trims trailing away-speech past the glance grace.
- **Built-in Camera preview** (tray toggle **Camera preview** and `cameraPreview` setting): non-activating bottom-right overlay during active camera-mode sessions showing mirrored video, face contours, green lip highlight while moving, head-direction arrow, muted indicator, and numbers-only drop/trim diagnostics.
- **Setup & Diagnose support for camera models:** `assets/live-models.json` pins the MediaPipe face models with commit hashes, sizes, SHA-256 checksums, and Apache-2.0 notices so `setup.cmd` downloads and verifies them automatically; Diagnose verifies the face models load and reports recent camera-mode drops, trims, and skipped lip checks (numbers only).

### Changed

- Dictation and talk-back no longer warn **Focus moved** when the app moves the cursor by itself while they record, as agent apps do when a new session gets its first message. They now follow that move to the new message box, as voice mode already did. A move you make yourself, with a click or a key, still shows the warning, as does a move to another app or to another kind of box.
- **Cancel (`Ctrl+Shift+0`)** never ends voice mode. It stops a reply that is being read and clears speech not yet sent, however often it is pressed; press **Ctrl+Shift+6** to end voice mode. (In 1.0.1 it still ended voice mode when no reply was playing.)
- **Ctrl+Shift+6** shows **○ Starting…** the moment it is pressed, instead of after the check of the text box.

### Fixed

- The voice mode badge no longer stays on **○ Voice — waiting for you to speak** while you are already speaking: right after voice mode opens, while the speech models are still loading, and when you speak softly.

## [1.0.1] - 2026-12-11

### Added

- **Speaker mode (prevent echo)** in the tray's **Read-aloud** menu (`"speakerMode": true` in `settings.json`). Keeps voice barge-in off while replies play on speakers (badge shows **♪ Speaking — muted**, with mic mute/unmute locked during read-aloud) so replies finish cleanly with zero echo loops, false cutoffs, or garbled words; earphones stay full-duplex when off.

### Changed

- Pressing **Cancel (`Ctrl+Shift+0`)** in voice mode while a reply is being prepared or read aloud now stops only the read-aloud and keeps voice mode open; pressing Cancel when not speaking still ends voice mode.

### Fixed

- Voice mode on laptop speakers no longer dictates its own read-aloud into the next turn. Capture transcription is now gated while a reply is playing (plus a short acoustic tail after playback drains), while barge-in stays active and replays a short pre-roll when you speak up to interrupt. Echo delay calibration now handles delays up to 1 s with actual WASAPI render-start timestamps, and echo word-filtering compares against post-normalization spoken text without bypassing echo drops on false loudness spikes.
- Voice mode speech pickup no longer requires shouting after long prompts or right after a reply finishes: pitched user speech no longer inflates the room background noise floor, phantom post-playback echo state clears once the playback gate opens, barge-in stops discard open calibration so interrupting speech never inflates echo gain, and turn loudness thresholds are eased.
- Voice mode on speakers no longer gets stuck in false self-interrupt / resume echo loops or mixes active reply audio into your words: when `SelfEcho` detects unreliable/leaking speaker echo (low correlation with real mic lift), voice barge-in is automatically disabled during playback so replies finish cleanly; on clean linear speakers, barge-in cuts WASAPI hardware playback immediately, plays a soft tick, discards 250 ms of overlapping audio without auto-resuming, and opens cleanly in silence. Earphones and headphones stay full-duplex with pre-roll preserved.
- Quiet room noise and non-speech sounds (like yawns) no longer trigger zero-duration hotword hallucinations (such as `"Claude Claude Claude …"` or a standalone guessed `"Claude."`) in Parakeet TDT: zero-duration low-confidence hotword emissions from `modified_beam_search` are stripped at the decoder while preserving real single-word and repeated speech.
- Voice mode no longer warns **Focus moved** right after your first message in a new session. Agent apps such as Claude Code and Antigravity move the cursor to a new message box when a session starts; voice mode now follows a move the app makes by itself. A move you make yourself, with a click or a key, still shows the warning, as does a move to another app or to another kind of box.
- Read-aloud no longer spells out common plural words (such as `gets`, `wants`, `fonts`, `apps`) letter-by-letter as acronyms.

## [1.0.0] - 2026-12-09

The first release with voice mode: talk with your agent hands-free, like a voice assistant. Click into the agent's message box and press **Ctrl+Shift+6**; see [Voice mode](README.md#voice-mode) in the README.

### Added

- Voice mode has two badges where it had one: **○ Voice — waiting for you to speak** while the microphone is open and nobody is speaking, and **◉ Voice — listening** while Confab hears you.

### Changed

- Voice mode needs you to speak up to stop a reply, and stops it only when it is sure it hears speech. Quiet sounds and the echo of a reply from the laptop's speakers stop it much less often, and one or two words from a sound too quiet to be a voice are not sent. Words are still captured as before, so a soft first word is kept. Dictation and talk-back hear as before.
- Voice mode keeps every word you say. When it isn't sure whether a word was you or the reply's echo, it sends it. On a laptop's speakers, a word of the reply can therefore end up next to yours; earphones avoid that. A message made mostly of the reply's own words, heard as it read them, is still taken for its echo.

### Fixed

- Voice mode reads the newest reply. When the agent answered your first message and then one you sent while it worked, Confab read both answers in full. It now finishes the sentence it is reading and goes on with the newer answer. Talk-back still reads each answer.
- Voice mode no longer sends you its own reply. A "hmm" while a reply was read aloud stopped the reply, and then the part of it the microphone had heard was sent as your message. The same could happen without a "hmm", during the first reply after voice mode started or when two replies followed each other.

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
