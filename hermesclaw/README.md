# HermesClaw

A desktop **Hermes x OpenClaw hybrid**: an always-on autonomous agent that lives on your desktop, drives the Windows GUI (mouse, keyboard, windows, screen), reasons about what it sees, and lets you hot-swap the reasoning model underneath.

Inspired by the architecture of Hermes-style swappable reasoning models and OpenClaw-style agentic device control — implemented from scratch as a compact, auditable Electron app with zero runtime npm dependencies.

## Features

- **Full autonomy loop** — the model plans, calls tools, observes results (including screenshots), and iterates until the goal is done or max steps is reached.
- **Windows desktop control** (PowerShell/user32 based, no native builds):
  - shell commands (PowerShell; bash on Linux/macOS)
  - file read/write/list/search
  - screenshots via Electron desktopCapturer
  - mouse move/click/double-click/right-click/scroll (SendInput)
  - keyboard typing, key presses, hotkeys (SendKeys)
  - window enumeration / focus / close (user32)
  - clipboard read/write
- **Swappable reasoning models** — switch provider/model at runtime from the UI:
  - **Ollama** (`http://127.0.0.1:11434`) with native tool-calling and `think` passthrough for reasoning models (qwen3, deepseek-r1, ...)
  - **OpenAI-compatible** endpoint for Atomic Chat, LM Studio, vLLM, llama.cpp server, OpenRouter, etc.
- **Autonomy modes**
  - `Confirm actions` — every actuating tool call raises an approval card you approve/deny (default)
  - `Full auto` — act immediately
  - `Read-only` — actuating tools are refused
- **Session history** persisted to disk under your user data dir.
- **Live side panel** — pending approvals, last screenshot, activity log.

## Requirements

- **Node.js >= 22.12.0** (required by `electron@^43.4.1`; `package.json` `engines` currently lists `>=20`) or **Bun**
- **Windows 10/11** recommended for full desktop control:
  - On **Linux**, `shell` (`bash`), file tools, and Electron `screenshot` (`desktopCapturer`) work out of the box; mouse/keyboard automation requires `xdotool`, window management requires `wmctrl`, and clipboard tools require `xclip` or `xsel`.
  - On **macOS**, `shell` (`bash`), file tools, and Electron `screenshot` work; mouse/keyboard/window/clipboard tools fall back to X11 utilities (`xdotool`, `wmctrl`, `xclip`/`xsel`) and do not have native macOS backends.
- A local model server:
  - Ollama: `ollama pull qwen3:8b` (vision-capable model needed if you want the agent to *see* screenshots, e.g. `qwen2.5vl`, `llama4`)
  - or any OpenAI-compatible server
  - or `node fake-ollama.js` (included mock server on `http://127.0.0.1:11434` for local UI round-trip testing)

## Run

```bash
cd hermesclaw
npm install          # installs dependencies (also creates an untracked package-lock.json)
npm run typecheck    # optional: typecheck without emitting
npm run build        # compile TypeScript to dist/
npm start            # or: npx electron . (downloads Electron binary on first run)
```

> **Note on Electron binary download:** `electron` 43.x does not use a `postinstall` script — `npm install` installs the package without downloading the Electron binary. The first `electron` invocation (`npm start`, `npx electron .`, or `npx electron --version`) downloads the binary automatically (`Downloading Electron binary...`).

Bun users:

```bash
cd hermesclaw
bun install
bun run build
bunx electron .      # downloads/runs the Electron binary
```

## Verification (smoke tests)

After `npm run build` (the test scripts import compiled files from `dist/`):

```bash
cd hermesclaw
npm run build
node test-provider.js
node test-agent.js
node test-approval.js
```

For manual UI testing without a live LLM backend, run `node fake-ollama.js` in one terminal and `npm start` in another.

## Windows x64 installer

No prebuilt installer is committed in the repository (`hermesclaw/artifacts/` is gitignored). Build the NSIS installer or unpacked app locally:

```bash
cd hermesclaw
npm install
npm run dist         # produces release/HermesClaw-Setup-0.1.0-x64.exe (and release/win-unpacked/)
```

To build only the unpacked directory without creating the NSIS `.exe` installer:

```bash
cd hermesclaw
npm run dist:dir     # produces release/win-unpacked/HermesClaw.exe
```

Notes:
- Building on **Windows** works out of the box.
- Building on **macOS** works out of the box via `electron-builder` (downloads `winCodeSign`, `wine-4.0.1-mac`, and `nsis` binaries automatically on first run; produces an unsigned installer unless code-signing credentials are configured).
- Building on **Linux** requires Wine (`sudo apt install wine wine32 wine64`) if system Wine is needed by `electron-builder` / `rcedit` to stamp the `.exe` icon and version resources.
- The UI is a custom frameless window styled after Windows 11 Fluent (WinUI): title bar with min/max/close, Segoe UI Variable, mica-style layers, segmented autonomy control, toggle switch, acrylic-ish panels.

## Usage

1. Pick backend (Ollama or OpenAI-compat) and hit ⟳ to load models; select one.
2. Choose an autonomy mode. Start with **Confirm actions**.
3. Type a goal, e.g. *"Open Notepad, write 'hello world', save it to Desktop\notes.txt"*.
4. Watch the agent screenshot, click, and type. Approve or deny actions when cards appear.
5. Toggle **Thinking** to pass extended-thinking flags to reasoning-capable models.

### Example goals

- "Find all CSVs under Documents newer than last month and summarize them"
- "Check why my printer app shows offline: open it, screenshot the settings, diagnose"
- "Organize my Downloads folder into subfolders by file type"

## Safety

- Default mode asks before every actuating action (shell, writes, input automation).
- The agent's system prompt forbids retrying denied actions and mandates verification via evidence.
- All actions and outputs are visible in the transcript; sessions are plain JSON on disk.
- This is a power tool: review what it does, keep `Read-only` for exploration, and never point it at accounts you cannot afford to lose.

## Architecture

```
build/
  icon.ico                Windows app icon
scripts/
  gen-icon.js             Generates build/icon.ico
src/
  shared/protocol.ts      IPC channels + message/tool/event types
  main/
    main.ts               Electron entry: window, IPC registry, session runners
    store.ts              settings.json persistence
    sessions.ts           per-session JSONL-style history store
    preload.ts            contextBridge API exposed to renderer
    providers/
      ollama.ts           /api/chat adapter (tools, thinking, images)
      openai.ts           chat/completions adapter (Atomic Chat/LM Studio/…)
      index.ts            provider factory
    agent/
      runner.ts           autonomous loop: model → tools → observe → repeat
      prompts.ts          operator doctrine system prompt
    desktop/
      shell.ts            process execution (PowerShell/bash) + PS script runner
      input.ts            mouse/keyboard automation (user32/xdotool)
      windows.ts          window enum/focus/close (user32/wmctrl)
      clipboard.ts        Get/Set-Clipboard / xclip
      files.ts            fs tools
      screen.ts           desktopCapturer screenshots
      tools.ts            tool registry (schemas + handlers + danger levels)
  renderer/               vanilla JS UI (chat, approvals, activity, settings)
fake-ollama.js            local mock Ollama server on 127.0.0.1:11434
test-agent.js             AgentRunner smoke test (requires npm run build)
test-approval.js          approval-gate smoke test (requires npm run build)
test-provider.js          OllamaProvider smoke test (requires npm run build)
```

The loop: `user goal → LLM (+19 tool schemas) → tool_calls → approval gate → execute → results/images back into context → … → task_done`.

## Roadmap ideas

- OCR fallback for non-vision models
- Scheduled/proactive tasks (cron-style goals)
- Skill library (reusable playbooks like OpenClaw skills)
- Streaming token output
- Multi-monitor targeting
