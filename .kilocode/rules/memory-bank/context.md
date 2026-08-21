# Active Context: Next.js Starter Template + HermesClaw Desktop Agent

## Current State

**Template Status**: ✅ Ready for development
**HermesClaw**: ✅ v0.1.0 implemented in `hermesclaw/` (Electron desktop agent)

The repo contains a Next.js 16 starter template plus a standalone Electron desktop agent app (`hermesclaw/`) that is independent of the Next.js app (own package.json, own tsconfig, zero runtime deps).

## Recently Completed

- [x] Base Next.js 16 setup with App Router
- [x] TypeScript configuration, Tailwind CSS 4, ESLint, memory bank
- [x] **HermesClaw desktop agent** (2026-08-21):
  - Electron main/preload/renderer architecture in `hermesclaw/src/`
  - LLM providers: Ollama + OpenAI-compatible (Atomic Chat/LM Studio), runtime model switching, thinking passthrough
  - Autonomous agent loop with 19 tools: shell, files, screenshot, mouse/keyboard (user32 SendInput/SendKeys on Windows, xdotool on Linux), window enum/focus/close, clipboard, wait, task_done
  - Autonomy modes: confirm (approval cards) / full auto / read-only
  - Session history persisted to userData; verified: typecheck clean, provider/agent-loop/approval tests pass
- [x] **Windows 11 Fluent UI + x64 installer** (2026-08-21, commit b5adba2):
  - Frameless window with custom title bar (min/max/close IPC), Segoe UI Variable, mica-style dark theme
  - WinUI controls: segmented autonomy control, toggle switch, combo boxes, accent buttons, Fluent cards/toasts
  - electron-builder NSIS x64 config (`npm run dist`); build verified end-to-end in sandbox (wine + wine32 installed) producing valid `HermesClaw-Setup-0.1.0-x64.exe` (~83MB)
  - Installer binary NOT in git (remote rejects packs >850KB); rebuild locally with `npm run dist` on Windows
- [x] **GUI verification in real Electron under Xvfb** (2026-08-21, commit e411601):
  - Wine cannot run Electron 34 (Win7-level API coverage) — installer itself verified OK under Wine (silent install + uninstaller)
  - Real Electron boot on virtual display found & fixed 3 bugs: sandboxed preload couldn't require shared module (inlined channel constants), CSS display:flex overrode [hidden] (added global rule), `const hermes` collided with contextBridge global (renamed to `hc`)
  - End-to-end UI test passed: message → IPC → agent runner → Ollama provider → fake backend → reply + thinking block rendered; session title/persistence verified
  - fake-ollama.js kept as a permanent local backend for testing without a real model server

## Current Structure

| File/Directory | Purpose | Status |
|----------------|---------|--------|
| `src/app/` | Next.js home page | ✅ Ready |
| `hermesclaw/` | Electron desktop agent (Hermes × OpenClaw hybrid) | ✅ Working |
| `hermesclaw/src/main/agent/runner.ts` | Autonomous loop + approval gating | ✅ Tested |
| `hermesclaw/src/main/desktop/*` | Windows/Linux desktop control tools | ✅ Windows via PowerShell/user32 |
| `hermesclaw/src/main/providers/*` | Ollama + OpenAI-compat adapters | ✅ Tested |
| `.kilocode/` | AI context & recipes | ✅ Ready |

## Current Focus

HermesClaw run instructions: `cd hermesclaw && npm install && npm run build && npx electron .` (Windows recommended for full desktop control; vision-capable model needed for screenshots).

Possible next steps: OCR fallback for non-vision models, streaming output, scheduled/proactive goals, skill library.

## Available Recipes

| Recipe       | File                                | Use Case                                           |
| ------------ | ----------------------------------- | -------------------------------------------------- |
| Add Database | `.kilocode/recipes/add-database.md` | When user needs data persistence (users, posts, etc.) |

## Pending Improvements

- [ ] Add more recipes (auth, email, etc.)
- [ ] Example components / testing setup recipe for the Next.js side
- [ ] HermesClaw: packaging (electron-builder), multi-monitor support

## Session History

| Date | Changes |
|------|---------|
| Initial | Template created with base setup |
| 2026-08-21 | Added HermesClaw Electron desktop agent under `hermesclaw/` |
