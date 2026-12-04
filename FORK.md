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
| Claude-like and ChatGPT-like skins, light and dark, following the system appearance; under them the bottom bar is an icon bar, and the Run buttons and phone toolbar take the skin's colours. Two bar settings: hide the version number, hide the server name. | `styles.css`, `mobile.css`, `index.html`, `settings-ui.js`, `session-ui.js`, `constants.js` |
| Conversation view: under the product skins the session's conversation replaces the terminal, with a reply box (model picker, attachments, dictation), a live activity card, the prompts waiting in Claude Code's queue, answer buttons for the agent's questions and a jump to the end. The bottom bar's own mic and attach hide while it is shown. | `reading-pane.js`, `reading-pane-choices.js`, `app.js`, `src/web/routes/session-routes.ts` |
| Subagent cards (opt-in): background agents as named helpers with live steps, each opening as a timeline of its messages; the name pack is a setting (Bible, saints, Hindu, Buddhist). | `reading-pane-agents.js`, `agent-name-packs.js`, `src/subagent-timeline.ts` |
| Brazilian Portuguese interface, the home screens' states and stamps included. | `i18n-pt-br.js`, `i18n.js`, `scripts/build.mjs` |
| Groq dictation (Whisper): recordings are saved before upload and survive network drops; a gold ring turns on the mic until the text lands. | `voice-input.js`, `voice-recordings.js`, `src/web/routes/groq-voice-routes.ts` |
| Case git button (setting, off by default): a read-only summary of the case's repository (changes, unpushed, to pull, worktrees) that opens a details window; on phones an icon with a check or warning mark and a worktree count. | `session-ui.js`, `index.html`, `styles.css`, `src/web/routes/worktree-routes.ts` |
| Phone header: plan usage, connection health, CPU and memory with charts, on every skin. | `app.js`, `panels-ui.js`, `mobile.css` |
| Home screens: cards show the session's description alone (else its name), past sessions fold behind a button, a switch hides the local model button, and Codeman opens on Home when there is no tab to resume. | `mobile-overview.js`, `home-sessions.js`, `app.js` |
| The case picker follows the active session. | `session-ui.js`, `app.js` |
| Browser-tab icon chosen from a built-in library, including character heads peeking in from the corner. | `src/web/favicon-catalog.ts`, `settings-ui.js`, `src/web/server.ts` |
| Claude Fable weekly limit in the plan usage chip. | `src/claude-plan-usage.ts`, `src/usage-telemetry.ts` |

## Syncing with upstream

The `upstream` remote points at Ark0N's repository and cannot be pushed to.

```bash
git remote add upstream https://github.com/Ark0N/Codeman.git   # once
git remote set-url --push upstream /dev/null                    # once
git fetch upstream
git merge upstream/master
```

Merge, never rebase, so upstream's history stays intact and each later merge only brings what is new.
GitHub Actions is disabled on the GitHub fork: the workflows stay identical to upstream, but nothing runs there.
