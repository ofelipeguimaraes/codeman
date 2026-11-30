# Felipe Guimarães's fork of Codeman

This repository is Felipe Guimarães's fork of [Codeman](https://github.com/Ark0N/Codeman) by Ark0N
(MIT).

## Rules for this fork

- **Everything is in English**: commit messages, code comments, UI text, docs and tests. This
  repository is public.
- Keep credentials and private infrastructure details out of tracked files.
- Every change of ours is its own commit on `master`, with a test where the code has tests.
- Merge upstream updates into `master` and resolve conflicts with fork changes by hand.

## What this fork changes

| Change | Where |
|---|---|
| No default `testcase` case: the case picker lists only real cases, and no session (shell or any CLI) starts without a chosen case. The server refuses `POST /api/quick-start` without `caseName`, so no `testcase` folder is ever created. | `src/web/public/session-ui.js`, `src/web/routes/session-routes.ts`, `src/web/schemas.ts` |
| Voice input: "Portuguese (Brazil)" (`pt-BR`) in the language list and as the default language. | `src/web/public/index.html`, `voice-input.js`, `settings-ui.js` |
| Terminal font: MesloLGSDZ Nerd Font Mono at size 12 by default, bundled as a WOFF2 subset so it also works where it is not installed (iPhone). | `src/web/public/fonts/`, `styles.css`, `constants.js` |
| Plan usage chip: per-device option "Plan Usage shows" — Used (default) or Remaining. The color still follows how much is used. | `src/web/public/app.js`, `settings-ui.js`, `index.html` |
| Page title: only the configured name (e.g. "VPS"), without `:hostname`. | `src/web/server.ts` |
| Claude plan usage is read from Anthropic every 2 minutes (the endpoint Claude Code's `/usage` reads), with the login Claude Code keeps on the host, read-only. Upstream only updated it from a live Claude Code statusline, so it went stale when no Claude session ran on that host. | `src/claude-plan-usage.ts`, `src/web/server.ts` |

## Syncing with upstream

```bash
git fetch https://github.com/Ark0N/Codeman.git master
git merge FETCH_HEAD
```
