# Felipe Guimarães's fork of Codeman

This repository is Felipe Guimarães's fork of [Codeman](https://github.com/Ark0N/Codeman) by Ark0N
(MIT).

## Why Conversation mode exists here

I love working in the terminal, and when I am at a computer I still use Codeman's Terminal mode all
the time. Conversation mode — paired with the Claude-like and ChatGPT-like skins — was built for a
very specific reason: **working from a phone**.

On a phone screen, a raw terminal quickly becomes too small, cramped and noisy, with dense status
bars and CLI chrome competing for a handful of rows. Rendering the same live tmux session as a clean
chat — the way ChatGPT and Claude look on the web — removes that visual clutter and makes reading
long answers, dictating prompts, answering agent questions and reviewing work on the go far easier
and much more productive, while keeping the real terminal one tap away whenever I want it.

*(Historical note: Conversation mode in `reading-pane*.js` was built from scratch in this fork on
top of `codeman@1.52.0` alongside the Claude and ChatGPT skins. Upstream `1.52.1` later added its
own experimental `chat-view.js`, hidden by default, desktop-only and without a message composer; the
two implementations are independent.)*

## Rules for this fork

- **Everything is in English**: commit messages (both title and description), code comments, UI
  text, docs and tests. This repository is public.
- Keep credentials and private infrastructure details out of tracked files.
- Every change of ours is its own commit on `master`, with a test where the code has tests.
- Merge upstream updates into `master` and resolve conflicts with fork changes by hand.

## What this fork changes

| Change | Where |
|---|---|
| **Claude-like and ChatGPT-like skins**: light and dark variants following system appearance (`prefers-color-scheme`), with neutral ChatGPT surfaces and blue accents, an icon bottom bar, skin-tinted Run buttons and phone toolbar (with a `↵ Enter` icon). Bottom-bar and header options: hide the version number, hide the instance-count stepper, hide the Recent Sessions list and the Web / URL section in the Run menu, show `~`-relative folder paths in the case picker, and choose header branding (`hidden`, `name`, or `Icon`). | `src/web/public/styles.css`, `mobile.css`, `index.html`, `settings-ui.js`, `session-ui.js`, `constants.js` |
| **Conversation view**: under the Claude and ChatGPT skins, a full chat view replaces the terminal on both phone and desktop (with floating switches to jump between Conversation and Terminal at any time). Includes a composer with an interactive model picker (Claude Code, Codex and Antigravity), full-screen expandable editor, file/image attachments, voice dictation and shared unsent draft; renders prompts and replies for Claude, Codex and Antigravity; copy buttons on both assistant replies and sent messages; live terminal activity card; queued Claude prompts; interactive answer buttons for CLI dialogs; and a jump-to-end button (phone and desktop). | `src/web/public/reading-pane.js`, `reading-pane-choices.js`, `app.js`, `src/web/response-viewer-transcript.ts`, `src/web/routes/session-routes.ts`, `src/tmux-manager.ts` |
| **Antigravity conversations**: local sessions read prompts and Markdown replies from their Antigravity conversation log. Remote and Docker sessions use the terminal transcript. Tool activity stays in the live activity card, and the composer and terminal headers show the model from the CLI footer. | `src/antigravity-transcript.ts`, `src/web/response-viewer-transcript.ts`, `src/web/public/reading-pane.js`, `src/config/cli-registry/stock.ts` |
| **Header tab groups**: right-click a session tab or use Session Options to create or join a named group. Drop an open tab on a group to move it there. The header shows one overlapping logo per CLI in the group. The group menu opens individual sessions or up to six terminals as tiles, with member selection when the group exceeds the window's tile capacity. Use × next to a member to move its open tab to Ungrouped. Groups sync across devices. | `src/web/public/app.js`, `tile-grid.js`, `styles.css`, `src/web/routes/tab-layout-routes.ts` |
| **Read-aloud player in conversations**: play assistant responses aloud with an inline player (play/pause, loading ring, 15s skip back/forward, 0.75×–2× speed), powered by browser speech synthesis or server-side Microsoft Edge neural voices (`node-edge-tts`), releasing audio cleanly before dictation starts. | `src/web/public/read-aloud.js`, `src/web/routes/read-aloud-routes.ts`, `reading-pane.js`, `index.html`, `styles.css` |
| **Subagent cards (opt-in)**: background agents appear beside the conversation as named helpers with live steps, each opening as a read-only timeline of its messages; 19 selectable name packs (common names, pop-culture/mythology/science packs, Bible, saints, Hindu and Buddhist). | `src/web/public/reading-pane-agents.js`, `agent-name-packs.js`, `src/subagent-timeline.ts` |
| **Cross-device user preferences sync**: browser preferences (skin, language, bar/panel toggles, layout, terminal font size, voice and read-aloud settings, shortcut overrides, animations and active session) sync to the server per signed-in owner instead of living only in one browser's `localStorage`, keeping phone and desktop aligned. | `src/web/user-preferences.ts`, `src/web/routes/system-routes.ts`, `src/web/server.ts`, `src/web/public/settings-ui.js` |
| **Plan usage & system meter (Claude, Antigravity, Codex, Copilot)**: reads Claude plan usage (including the Fable weekly limit) directly from Anthropic every 2 minutes using the host login (read-only) so it never goes stale when idle, and reads Antigravity Gemini and third-party 5-hour/weekly quotas via `agy usage --json`. Shares one compact meter list across desktop and phone with connection health badge, CPU, memory and charts, a Used vs Remaining option, and customizable desktop meter layout (`current`, `inline`, `popover`, `hidden`) and provider selection. Each limit shows a countdown to its reset, and a refresh control re-reads plan and system figures on demand, with a cooldown and the time of the last plan update. | `src/claude-plan-usage.ts`, `src/utils/antigravity-plan-usage.ts`, `src/web/plan-usage-latest.ts`, `src/usage-telemetry.ts`, `src/web/server.ts`, `src/web/public/app.js`, `panels-ui.js`, `settings-ui.js`, `styles.css`, `mobile.css` |
| **Case git button & repository dashboard**: optional button beside the case (compact status/worktree icon on phones) that opens a read-only repository dashboard with a branch-state hero card, needs-attention alerts, summary tiles, 30-day commit bar chart, 13-week activity heatmap with daily hover cards, top authors, branch sync/freshness bars, worktrees by branch and commit timeline. The bottom bar's Git activity and status chips open bounded previews (commits to push and pull, linked worktrees, changed files) that can be pinned open. | `src/web/public/session-ui.js`, `index.html`, `styles.css`, `src/web/routes/worktree-routes.ts`, `src/git-workspace-status.ts` |
| **Brazilian Portuguese interface**: full `pt-BR` translation across the web UI, conversation view, CLI model pickers, file upload notifications, git dashboard and home-screen states/timestamps. | `src/web/public/i18n-pt-br.js`, `i18n.js`, `scripts/build.mjs` |
| **Voice input & Groq dictation (Whisper)**: Portuguese (Brazil) (`pt-BR`) added and set as default; Groq recordings are persisted locally before upload to survive network drops, with a turning gold ring on the mic until transcription lands. | `src/web/public/index.html`, `voice-input.js`, `voice-recordings.js`, `settings-ui.js`, `src/web/routes/groq-voice-routes.ts` |
| **Home screens & case picker**: phone home cards (live and past conversations) show each session's CLI logo alongside its description (else its name), past sessions fold behind a button, a switch hides the local model button, another hides the home screen slogan, open tabs on the desktop home screen fill the left gutter and continue in the right one, and Codeman opens on Home when there is no tab to resume. The case picker follows the active session, honors folder labels and includes a multi-word search box on mobile. | `src/web/public/mobile-overview.js`, `home-sessions.js`, `session-ui.js`, `app.js`, `mobile.css` |
| **No default `testcase` case**: the case picker lists only real cases, and no session (shell or any CLI) starts without a chosen case (`POST /api/quick-start` requires `caseName`, so no `testcase` folder is created). | `src/web/public/session-ui.js`, `src/web/routes/session-routes.ts`, `src/web/schemas.ts` |
| **Browser-tab icon library**: 21 original icons (including character heads peeking in from the corner) in 13 palettes under App Settings → Appearance → Icon. The selected icon appears in a circle above the name on the dashboard. It is also rendered as PNG for the installed app (including a full-bleed maskable variant) and for push notifications. | `src/web/favicon-catalog.ts`, `src/web/favicon-png.ts`, `src/web/public/settings-ui.js`, `src/web/public/sw.js`, `src/web/server.ts` |
| **Desktop app (macOS)**: View → Dock Icon → Choose Icon… picks the Dock icon from the same catalogue of icons and colours, previewed as the Dock draws them; View → Appearance chooses Use System Setting (default), Light or Dark for every window, so the system-tracking skins can go light. Both are kept in `desktop.json`. File drops go to the visible server tab, and background tabs retain their terminal dimensions. | `packages/desktop/src/dock_picker.rs`, `dock_icon.rs`, `menu.rs`, `config.rs`, `main.rs` |
| **Terminal font & clean titles**: MesloLGSDZ Nerd Font Mono at size 12 by default, bundled as a WOFF2 subset so it works on iPhone; page and push notification titles show only the configured display name without `:hostname`. | `src/web/public/fonts/`, `styles.css`, `constants.js`, `src/web/server.ts` |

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
