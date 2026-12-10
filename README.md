# open-claw-hybrid

Repository containing the **HermesClaw** desktop agent app (`hermesclaw/`) alongside a root Next.js 16 starter template (`src/`).

## Repository Layout

- `hermesclaw/` — **HermesClaw**, an Electron + TypeScript desktop autonomous agent with swappable Ollama and OpenAI-compatible model backends. See [`hermesclaw/README.md`](./hermesclaw/README.md) for full setup, smoke tests, and Windows installer instructions.
- `src/` — Minimal Next.js 16 + React 19 + Tailwind CSS 4 template (`package.json` at repository root).

## Quick Start: HermesClaw (`hermesclaw/`)

Requires Node.js >= 22.12.0 (or Bun):

```bash
cd hermesclaw
npm install
npm run build
npm start            # or: npx electron . (downloads Electron binary on first run)
```

Run the smoke tests (after `npm run build`):

```bash
cd hermesclaw
node test-provider.js
node test-agent.js
node test-approval.js
```

## Quick Start: Root Next.js Template

```bash
npm install          # or: bun install
npm run typecheck    # tsc --noEmit
npm run lint         # eslint
npm run dev          # start Next.js dev server
```

> **Note:** `src/app/layout.tsx` loads `Geist` and `Geist_Mono` via `next/font/google`, so `npm run build` (`next build`) requires outbound network access to `fonts.googleapis.com` and will fail in offline environments.
