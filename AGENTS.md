## Optional Feature Guides

When users request features beyond the base template, check for available recipes in `.kilocode/recipes/`.

### Available Recipes

| Recipe       | File                                | When to Use                                           |
| ------------ | ----------------------------------- | ----------------------------------------------------- |
| Add Database | `.kilocode/recipes/add-database.md` | When user needs data persistence (users, posts, etc.) |

### How to Use Recipes

1. Read the recipe file when the user requests the feature
2. Follow the step-by-step instructions
3. Update the memory bank after implementing the feature

## Memory Bank Maintenance

After completing the user's request, update the relevant memory bank files:

- `.kilocode/rules/memory-bank/context.md` - Current state and recent changes
- Other memory bank files as needed when architecture, tech stack, or project goals change

## Never held up (Brent, 2026-12-06)

Never wait on a review or any hold while an agent is available: use the first fallback when a wait limit passes (a review not started in 15 minutes goes to Devin or a fresh read-only Claude session as a provisional review; Codex re-checks the exact head before merge). After three attempts at the same hold with no progress, retire the item and queue one decision card for Brent in the project chat; never leave it stalled. Every open task, card and PR carries a priority class (security, review, merge, build, card, idea). Source and table: nousloopsolutions/Nous-hub `AGENTS.md` "Never held up", `docs/hub/hold-table.v1.json`, ROADMAP N91 (PR 1101).
