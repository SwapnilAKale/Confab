<img width="800" height="450" alt="confab-demo" src="https://github.com/user-attachments/assets/a0814d77-a7bd-4976-89ed-00ff8ebbd08d" />

# Confab

Local, offline dictation for Windows, with spoken replies from your coding agent when you ask for them.

- **Dictate anywhere.** Press a hotkey, speak, press again: the text is pasted into the box you were typing in. It is never sent with Enter, so you review it first. Terminals are the exception: there the text is copied to the clipboard instead (see [Terminals](#terminals)).
- **Talk-back.** Dictate with the talk-back hotkey and the agent's reply to that message is read aloud. Everything else stays silent.
- **Voice mode** (new in 1.0). Talk to your agent hands-free: each thing you say is sent when you pause, the reply is read aloud, and you can interrupt it just by speaking. See [Voice mode](#voice-mode).
- **Camera mode (optional).** Keep dictation open while you work: Confab pastes what you say only when you are facing the screen and speaking, ignoring other voices and videos. The camera runs only while a session is active, never in the background.
- **Private.** Speech recognition, speech synthesis and camera tracking run locally on your PC. No audio, video frames or text leave it. By default Confab checks GitHub once a day for a newer release (fetching only a static version file, with no user or machine data sent); untick **Check for updates** in the tray menu to stay completely offline after setup.

Works with Claude Code, Codex, Cursor, Antigravity and other agents with lifecycle hooks (see [Supported agents](docs/SUPPORTED_AGENTS.md)), and with your own agent through a small HTTP call (see [Custom agents](docs/CUSTOM_AGENTS.md)).

## Requirements

- Windows 10 (version 1809 or later) or Windows 11, 64-bit.
- About 3 GB of free disk space during setup (1.2 GB once installed), and about 1.5 GB of memory while the speech models are loaded. They unload after 15 minutes without use.
- A microphone and speakers, and an internet connection for setup.

Nothing else: setup brings its own copy of Node.js. You don't need administrator rights, and setup changes no Windows security or firewall settings.

**Smart App Control.** Confab is not code-signed yet. On PCs where Windows' Smart App Control is turned on (Windows Security → App & browser control), Windows decides by reputation whether to let unsigned program files run, and it may block one of the speech engine's files. If that happens, the tray menu → **Diagnose…** names the blocked file. Confab never changes this setting for you.

## Install

1. Download `Confab-v….zip` from the [latest release](https://github.com/SwapnilAKale/Confab/releases/latest), unzip it, and open the folder. _(If you prefer git, `git clone https://github.com/SwapnilAKale/Confab.git` works too.)_
2. Click the address bar of the folder window, type `powershell` and press Enter. A PowerShell window opens in the folder.
3. Run:
   ```powershell
   .\setup.cmd
   ```
   Double-clicking `setup.cmd` works too: the window then stays open at the end until you press Enter, so you can read the result.

Setup takes a few minutes. It:

- checks the PC and says plainly if something is missing;
- installs an official, signed Node.js for Confab's own use;
- downloads the speech and camera models (about 1 GB) from their official sources and checks every file against the SHA-256 checksums in [`assets/live-models.json`](assets/live-models.json). If the download is interrupted, run `.\setup.cmd` again and it carries on where it stopped;
- installs Confab into `%LOCALAPPDATA%\Confab`, starts it, and starts it at every sign-in. **Confab** appears in the Start menu and in **Settings → Apps**;
- finds the coding agents on the PC and offers to connect each one.

If you start setup from a terminal inside another app (for example a coding agent's built-in terminal), it may continue in a new PowerShell window: some apps give their terminal a private copy of AppData, and Confab installed there could not start with Windows. The new window installs it normally. Its log is `%TEMP%\confab-setup.log`.

After setup you can delete the downloaded folder. Running setup again is safe: it repairs or updates the installation and never duplicates anything. When a newer release is published on GitHub, Confab notifies you once and highlights **Updates (v… available) → Restart to update (v…)** in the tray menu; click it to download, verify and install the update in place and restart Confab automatically while keeping your settings, speech models and connected agents. You can also click **Updates → Check for updates…** at any time.

What changed in each version is listed in the [changelog](CHANGELOG.md).

If setup stops partway (a lost connection, a closed window, a full disk), nothing is left half-updated. Each part (the uninstaller, Node.js, the app, its libraries) is prepared beside the installation and swapped in whole, so it is either as it was or completely new. Until setup finishes, Confab does not start; at sign-in it says that setup did not finish. Run `.\setup.cmd` again to complete it, or uninstall it: the uninstaller and its **Settings → Apps** entry are put in place first, so even an unfinished installation can be removed.

A Confab icon appears in the taskbar tray. Windows may put it under the **^** arrow; you can drag it onto the taskbar.

## Use

Click into any text box, in any app, then:

| Hotkey           | What it does                                                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ctrl+Shift+8** | **Dictate.** Press, wait for the beep and the red badge, speak, press again. The text is pasted into the box.                                                                                                 |
| **Ctrl+Shift+7** | **Dictate with talk-back.** The same, with a purple badge. When you send that message to a connected agent, its reply is read aloud once.                                                                     |
| **Ctrl+Shift+6** | **Voice mode** (on/off). Talk to the agent hands-free in the box you clicked into. See [Voice mode](#voice-mode).                                                                                             |
| **Ctrl+Shift+9** | **Prompt mode** *(optional, off by default)*. Speak freely, fix dictation errors, and rewrite your thoughts into a clean prompt before pasting (no Enter). Enable in tray → **Prompt mode…** with your own API key (Google Gemini, OpenAI, or Anthropic Claude). |
| **Ctrl+Shift+0** | **Cancel / Resume.** Stops a reply that is being read, discards a recording in progress and cancels a waiting talk-back. Pressed when there is nothing to cancel, it reads the rest of the reply you stopped. |

- A small badge near the pointer shows what is happening: Starting…, Dictating, Talk-back, Prompting, Transcribing, Refining prompt…, Pasted.
- If you click away while recording, the badge warns you. If the text can't be pasted into the same box, it is copied to the clipboard instead, and a notification tells you.
- The first dictation after start-up, or after 15 idle minutes, takes longer while the models load.
- A dictation can last up to 10 minutes. At 10 minutes it stops by itself with three falling tones, and what you said is pasted as usual. Press the hotkey again to continue.
- Only the opening of a reply is read: its first paragraph, up to 3 sentences. Tick **Read full reply** in the tray to hear the whole reply. Code, file paths, links and JSON are never read out.

**Tray menu** (click the icon): **Read-aloud** (**Talk-back only**, **Off**, **Read full reply**, **Speaker mode (prevent echo)**, **Replay last reply**, **Resume stopped reply**, **Voice…**, **Speed**), **Shortcuts** (live hotkeys, **Pause hotkeys**, **Mute voice mode**), **Status badge near pointer**, **Camera mode**, **Camera preview**, **Language** (switch between **English** and **Portuguese**, or open **Manage languages…** to download or remove optional language packs on demand), **Custom words…**, **Prompt mode…**, **Connect agents…**, **Diagnose…**, **Updates** (**Restart to update**, **Check for updates…**, **Check for updates automatically**), **Restart Confab**, **Uninstall Confab…** and **Quit Confab**. After quitting, start it again from **Start → Confab**.

### Camera mode

Camera mode is off by default. Tick **Camera mode** in the tray menu to use it with **Ctrl+Shift+8** (dictate), **Ctrl+Shift+7** (talk-back) and **Ctrl+Shift+6** (voice mode, see [Camera mode in voice mode](#camera-mode-in-voice-mode)):

1. Click into a text box and press **Ctrl+Shift+8** (or **Ctrl+Shift+7**). Both the microphone and webcam start, and a small preview window appears in the bottom-right corner if **Camera preview** is ticked.
2. Speak while facing the screen. Each time you pause — or look away after finishing a sentence — what you said is pasted into the box right away without pressing Enter, and the session stays open.
3. Other people talking, videos playing while you are silent, or speech while you are turned away are ignored. If you turn away and keep talking to someone else, only the part you said while facing the screen is pasted.
4. Press the hotkey again to paste anything left and turn off both the camera and the microphone. There is no 10-minute recording limit; the session ends by itself after 10 minutes without accepted speech.
5. With talk-back (**Ctrl+Shift+7**), the reply is read aloud while the session stays open. On laptop speakers, tick **Read-aloud → Speaker mode (prevent echo)**: Confab then stops listening while a reply plays (the badge shows **♪ Speaking — muted**), so the reply is never pasted. With earphones, leave it unticked and you can keep dictating over the reply.
6. **Ctrl+Shift+0** never ends a camera session. It stops a reply that is being read, or throws away what you said that is not pasted yet, or resumes a stopped reply.

The camera never runs in the background, and frames stay strictly in memory — they are never saved to disk or sent anywhere. If the camera is busy, missing or blocked by Windows privacy settings, camera mode stops with a notification rather than falling back to the microphone alone; untick **Camera mode** in the tray to dictate with the microphone only.

#### Camera mode in voice mode

With **Camera mode** ticked, voice mode (**Ctrl+Shift+6**) uses the camera too:

- **What is sent:** the same rule as dictation. What you say while facing the screen with your lips moving is sent. Speech while you look away, or while your lips don't move (someone else, a video), is not. If you turn away and keep talking, only what you said while facing the screen is sent, at the first half-second break in the talking instead of after the usual 1.2 s pause.
- **Interrupting a reply:** only your voice while you face the screen with your lips moving stops it. A reply may stop up to about half a second later than without the camera, and a very short word with little lip movement may not stop it: press **Ctrl+Shift+0** then. If your mouth is covered (a hand on your chin), facing the screen is enough.
- **Speaker mode** works as before: with it ticked, speaking never interrupts a reply, with or without the camera. On speakers without it, the lip check keeps the reply's own echo from interrupting while your lips are still.
- Voice mode ends by itself after 10 minutes without anything sent, so a television talking nearby does not keep it open. If the camera is busy, missing or stops working, voice mode ends with a notification; untick **Camera mode** to use voice mode with the microphone only.

### Voice mode

Voice mode lets you talk with an agent hands-free, like a voice assistant:

1. Click into the agent's message box (the Claude, Codex or Antigravity app, or Cursor's or VS Code's agent panel) and press **Ctrl+Shift+6**. The badge shows **○ Voice — waiting for you to speak**.
2. Speak up, as you would to a person across the desk. While Confab hears you the badge shows **◉ Voice — listening**. When you pause, what you said is sent (**➤ Sent**).
3. The agent's reply is read aloud, and voice mode keeps listening.
4. To interrupt a reply, just start talking. What you say becomes the next message. If nothing was said (a "hmm" or a sound), the reply carries on from the sentence where it stopped.
5. To mute the microphone without leaving voice mode, tap **Ctrl+Shift** (press both, then let go), or click **Mute voice mode** in the tray menu. Replies are still read; tap again to unmute.
6. Press **Ctrl+Shift+6** again to end voice mode. Confab stops speaking, and anything you were still saying is pasted into the box without being sent, so you can check it first. Voice mode also ends by itself after 10 minutes of silence.

Things to know:

- **Use the agent's app or chat panel.** In the terminal panels of VS Code and Cursor your words are pasted, and you press Enter yourself. Terminal windows get the clipboard, as with dictation.
- **Stay in the box you started in.** If you click elsewhere, the badge warns you, and what you say goes to the clipboard instead of being sent. When the app moves the cursor itself, as many agent apps do when a new session starts, voice mode follows it to the new message box. Dictation and talk-back do the same while they record.
- **Speak up to interrupt.** A reply stops when you talk over it at normal speaking loudness; small noises don't stop it. Words said more quietly are still sent.
- **Headphones or earphones work best; use Speaker mode on laptop speakers.** Earphones give full-duplex voice mode where you can interrupt mid-reply just by speaking. On laptop speakers, tick **Read-aloud → Speaker mode (prevent echo)** in the tray menu: Confab keeps the microphone gated while each reply plays (badge shows **♪ Speaking — muted**, with mic mute/unmute locked during read-aloud) so replies play cleanly with zero echo, false cutoffs, or garbled words. Press **Ctrl+Shift+0** to stop read-aloud (it never drops voice mode — use **Ctrl+Shift+6** to end voice mode). With Speaker mode off on speakers, talking still interrupts a reply, but the reply's own echo can interrupt it too: the badge shows **♪ Speaking — to stop echoes, switch on Speaker mode**, and a notification says the same once per voice mode session.
- **One reply at a time.** If you send another message while the agent is still working, only the newest reply is read. If the agent answers your first message before it gets to the second, Confab starts reading that answer, finishes the sentence it is on when the next answer arrives, and reads the next one instead. With Antigravity and Cursor, wait for the agent to finish before speaking again.

### Terminals

Confab does not type into terminal windows. In Windows Terminal, PowerShell and Command Prompt windows, the dictated text is copied to the clipboard instead, with a notification; check it and paste it with **Ctrl+V**. This applies to agents that run there too, such as the Claude Code, Codex or Gemini CLI. Dictation never lands in a shell command or an agent's terminal prompt by surprise.

The terminal panels inside VS Code and Cursor are different: Confab pastes there directly, so dictating to an agent CLI in those panels works like any other box. The text is never sent with Enter. Those panels don't let Confab read their text back to confirm the paste, so it keeps the text on the clipboard as a backup; if the badge says **Pasted** but nothing arrived, press **Ctrl+V**.

To dictate to an agent, use its app or its chat panel in the editor (the Claude app, the Codex app, Cursor's or VS Code's agent panel). Dictation pastes there directly.

## Connect your agents

Dictation works in every app with no setup. Talk-back needs a small hook in each agent, so that Confab can see which message was dictated and what the reply was.

Open the tray menu → **Connect agents…**. The window lists the supported agents and shows each one as:

- **Not installed**, or **Installed – not connected**: click **Connect**.
- **Connected**: talk-back works. **Disconnect** removes the hook and puts the agent's settings back as they were.
- **Connected – needs restart**: the agent was already running when you connected it. Restart it as the window says.
- **Needs action**: something to do in the agent itself, spelled out in the window. Click **Connect** to repair it. Codex, for example, runs a new hook only after it is trusted: connecting Codex has Codex trust Confab's own hooks (only those) for you. If Codex can't be asked, the window shows how to trust them yourself: in the Codex app or VS Code extension, **Settings → Hooks → Trust all**; in the Codex CLI, `/hooks`, then `t`.

Connecting changes only Confab's own entries, keeps a backup of the agent's file, and never needs the agent to be reinstalled or updated. See [Supported agents](docs/SUPPORTED_AGENTS.md) for what each agent supports.

Your own agent can use talk-back too, with the small Python or Node client described in [Custom agents](docs/CUSTOM_AGENTS.md).

## Uninstall

Any of these does the same:

- Tray menu → **Uninstall Confab…**
- **Settings → Apps → Installed apps → Confab → Uninstall**
- In PowerShell:
  ```powershell
  powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Confab\uninstaller\uninstall.ps1"
  ```

It asks whether to keep the downloaded speech models (to reinstall later without downloading them again) or delete them, then shows its progress and a summary. It removes the hook in every agent it connected, restoring each agent's settings; the background service, its sign-in entry, the Start menu and Settings entries; and the app, its Node.js, your Confab settings and any saved Prompt mode API keys (including from Windows Credential Manager).

It works in an order that never leaves Confab half-removed:

- It first checks, changing nothing, that every agent's settings file can be restored. If one cannot (it is open in another program or is not valid), it stops and says which file, and Confab stays installed and working.
- Agents are disconnected before anything else is removed.
- Before deleting any file it moves every folder aside, which fails if a file is in use. Then it puts everything back and says which folder is in use; nothing has been deleted.
- The **Settings → Apps** entry and the uninstaller itself are removed last. If an uninstall stops for any reason, Confab no longer starts, and **Settings → Apps → Confab → Uninstall** finishes the job.

## Settings

Settings live in `%LOCALAPPDATA%\Confab\resident\settings.json`. The tray writes some of them: it changes only the setting you click and leaves the rest of the file as it is. To edit the file, quit Confab first.

If Confab cannot read the file (a typing mistake, or a file cut short), it says so in a notification at start-up and uses the default settings until the file is fixed. If you change a setting in the tray before fixing it, Confab starts a new file and keeps the old one next to it as `settings.damaged.json`.

| Setting                          | Default                     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `language`                       | `"en"`                      | Active dictation and read-aloud language: `"en"` (English via Parakeet v2 + US/UK Piper voices) or `"pt"` (Portuguese + English tech-term code-switching via Parakeet v3 + Brazilian `faber` / European `tugao` Piper voices, downloaded on demand from tray → **Language**). |
| `readMode`                       | `"talkback"`                | `"talkback"` or `"off"`.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `hotkeys`                        | see above                   | `{"capture": "Ctrl+Shift+8", "talkback": "Ctrl+Shift+7", "voice": "Ctrl+Shift+6", "disarm": "Ctrl+Shift+0"}`. Ctrl+Shift plus a letter, number, F1–F24 or Space. `"voice": "off"` turns voice mode off. `"disarm"` is the Cancel / Resume key; `"disarm": "off"` turns it off.                                                                                                                                                                                       |
| `spokenSentences`, `spokenChars` | `3`, `400`                  | How much of a reply is read. `0` and `0` reads the whole reply.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `dateOrder`                      | `"dmy"`                     | How ambiguous dates such as 07/10/2026 are read: day first (`"dmy"`) or month first (`"mdy"`).                                                                                                                                                                                                                                                                                                                                                                       |
| `modelsIdleMs`                   | `900000`                    | Unload the models after this many idle milliseconds.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `voiceInterrupt`                 | `true`                      | `false`: in voice mode, talking no longer stops a reply.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `speakerMode`                    | `false`                     | `true`: **Read-aloud → Speaker mode (prevent echo)** in the tray. Keeps voice barge-in off while replies play so laptop speakers never trigger false cutoffs or echo loops.                                                                                                                                                                                                                                                                                          |
| `muteTap`                        | `true`                      | `false`: tapping Ctrl+Shift no longer mutes voice mode (the tray item still does).                                                                                                                                                                                                                                                                                                                                                                                   |
| `talkbackCapMs`                  | `7200000`                   | A talk-back still unused after this long is cleared (10 minutes to 24 hours).                                                                                                                                                                                                                                                                                                                                                                                        |
| `fullReply`                      | `false`                     | Read the whole reply instead of its opening (the tray's **Read full reply**). Overrides `spokenSentences` and `spokenChars` while on.                                                                                                                                                                                                                                                                                                                                |
| `badge`                          | `true`                      | Show the status badge near the pointer.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `cameraMode`                     | `false`                     | Use the webcam during dictation (`Ctrl+Shift+8`), talk-back (`Ctrl+Shift+7`) and voice mode (`Ctrl+Shift+6`) so speech is pasted or sent only when you are facing the screen and speaking (the tray's **Camera mode**).                                                                                                                                                                                                                                              |
| `cameraPreview`                  | `true`                      | Show the small bottom-right live preview overlay while a camera-mode session is active (the tray's **Camera preview**).                                                                                                                                                                                                                                                                                                                                              |
| `checkUpdates`                   | `true`                      | Check GitHub once a day for a newer release (fetches only `latest.json`; sends no personal data). An update is installed only if its download matches the SHA-256 published with the release. Set to `false` or untick **Check for updates automatically** in the tray menu to stay offline after setup.                                                                                                                                                             |
| `vad`                            | see below                   | How speech is found in the recording: `{"threshold": 0.3, "preSpeechSeconds": 0.75, "minSilenceSeconds": 0.5}`.                                                                                                                                                                                                                                                                                                                                                      |
| `tts`                            | `ljspeech`, `1.0`           | Speech synthesis voice and pacing: `{"voice": "ljspeech", "speed": 1.0, "silenceScale": 0.2}`. `voice` takes `"ljspeech"` (default US English), `"cori"` (UK English), `"faber"` (Brazilian Portuguese), or `"tugao"` (European Portuguese) — all Public Domain / CC0 and selectable from **Read-aloud → Voice…** in the tray; `speed` is `0.5`–`2.0`; `silenceScale` is `0.05`–`1.0`.                                                                            |
| `vocabulary`                     | built-in coding/AI terms on | Boosts recognition of AI, coding and agentic terms (such as Claude Code, agentic workflow, Confab, MCP, TypeScript, Supabase) in Parakeet and fixes unambiguous mishearings. Edit from the tray menu (**Custom words…**) or in `settings.json`: `{"terms": ["MyProject"], "replacements": {"my project": "MyProject"}}`. Set `"builtins": false` to use only your own list, `"boost"` (`0`–`8`, default `5`) to tune strength, or `"enabled": false` to turn it off. |
| `prompt`                         | off (`enabled: false`)      | Optional Prompt Engineering Mode (`Ctrl+Shift+9`): repairs ASR mistakes/fillers and rewrites rough dictation into a clean, structured prompt before pasting. Configure from tray → **Prompt mode…** with your own API key (`gemini`, `openai`, or `anthropic`). API keys are kept separately in `prompt-auth.json` (never in `settings.json`).                                                                                                                                   |

The `vad` values tune the speech detector (Silero VAD). Leave them alone unless dictation misbehaves, and change one at a time:

| Value               | Default | Range     | Raise it if…                                              | Lower it if…                                                 |
| ------------------- | ------- | --------- | --------------------------------------------------------- | ------------------------------------------------------------ |
| `threshold`         | `0.3`   | 0.05–0.95 | background noise (fans, typing) gets transcribed as words | soft or quiet speech is missed                               |
| `preSpeechSeconds`  | `0.75`  | 0–2       | the first word of a dictation is cut off                  | (rarely needed) a noise just before you speak is transcribed |
| `minSilenceSeconds` | `0.5`   | 0.1–2     | words around short pauses are dropped or garbled          | (rarely needed)                                              |

A pause only ends your dictation's current sentence group after about 2 seconds, whatever `minSilenceSeconds` is, and pressing the hotkey again always ends the recording. Quit Confab before editing `settings.json`, then start it again.

## Troubleshooting

Start with the tray menu → **Diagnose…**. It checks the speech models, the speech engine, the background service, the hotkeys and each connected agent's hook, and says in plain words what is wrong and what to do.

- **No tray icon:** start Confab from **Start → Confab**. If it still doesn't appear, run setup again (`& "$env:LOCALAPPDATA\Confab\app\setup.cmd"`); it repairs the installation.
- **Nothing happens on a hotkey:** hotkeys may be paused (tray menu), or another program holds the shortcut. Confab names it in a notification and takes the key back when it is free.
- **"Failed" badge:** the notification says why, for example an unavailable microphone.
- **Dictation in a terminal went to the clipboard:** that is by design; Confab does not type into terminal windows (see [Terminals](#terminals)). Paste it with Ctrl+V, or dictate into the agent's app or chat panel.
- **A reply was not read:** it is read only if you dictated the message with Ctrl+Shift+7, or sent it in voice mode, and the agent is **Connected** in **Connect agents…**. An agent that shows **needs restart** or **needs action** isn't running the hook yet.
- **Connected, but the agent never calls Confab** (Diagnose shows "No hook call recorded yet"): the agent may still be running without its hooks loaded, for example right after it updated itself. Quit and reopen the agent. In Codex, **Settings → Hooks** should then list three Confab hooks.
- **Setup stopped:** it says why. Fix that and run it again; it carries on where it stopped.
- **Logs:** `%LOCALAPPDATA%\Confab\resident` holds `requests.jsonl` (each talk-back decision), `hooks.jsonl` (each hook call) and `resident-error.log`. They never contain your prompts or replies.

## For developers

To run from a checkout instead of installing: `npm install`, then `npm start`. `npm test` runs the tests. `node scripts/agent-hooks.cjs install <agent>` connects an agent from the command line, and `node scripts/agents.cjs list` shows what the tray shows. See the [developer guide](docs/DEVELOPER_GUIDE.md).

## Licence

Confab's own code is released under the [MIT licence](LICENSE): free to use, change and share, with no warranty. The speech models and libraries it uses are not part of this licence; they keep their own, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Setup downloads the models from their publishers, and they are not stored in this repository.
