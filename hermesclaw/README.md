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

- Node.js >= 20 (or Bun)
- Windows 10/11 recommended for full desktop control (Linux works via xdotool/wmctrl where installed)
- A local model server:
  - Ollama: `ollama pull qwen3:8b` (vision-capable model needed if you want the agent to *see* screenshots, e.g. `qwen2.5vl`, `llama4`)
  - or any OpenAI-compatible server

## Run

```bash
cd hermesclaw
npm install        # downloads electron binary via postinstall
npm run build      # compile TypeScript to dist/
npx electron .     # launch
```

Bun users:

```bash
bun install
bun run build
bunx electron .    # fetches the electron binary on demand
```

If `bun install` did not download the Electron binary, add `"trustedDependencies": ["electron"]` to package.json and reinstall, or just use `npx electron .`.

## Windows x64 installer

A ready-made installer is committed at `hermesclaw/artifacts/HermesClaw-Setup-0.1.0-x64.exe` (NSIS, 64-bit). It installs per-user with desktop + Start Menu shortcuts and lets you pick the install directory.

To rebuild the installer yourself:

```bash
cd hermesclaw
npm install
npm run dist       # produces release/HermesClaw-Setup-<version>-x64.exe
```

Notes:
- Building on **Windows** works out of the box.
- Building on Linux requires Wine (`sudo apt install wine wine32 wine64`) because electron-builder stamps the exe icon/version resources through rcedit.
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
```

The loop: `user goal → LLM (+19 tool schemas) → tool_calls → approval gate → execute → results/images back into context → … → task_done`.

## Roadmap ideas

- OCR fallback for non-vision models
- Scheduled/proactive tasks (cron-style goals)
- Skill library (reusable playbooks like OpenClaw skills)
- Streaming token output
- Multi-monitor targeting
