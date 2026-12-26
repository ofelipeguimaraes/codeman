# Notifications and Approvals

An agent that stops to ask a question, with nobody watching, is a run that quietly wasted an
hour. This page covers every way Codeman tells you it needs you, and how to answer without
opening the session.

## The signals, cheapest first

| Surface                        | Reaches you                                      | Default |
| ------------------------------ | ------------------------------------------------ | ------- |
| Tab alert                      | While the dashboard is open                      | On      |
| Browser title flash            | Another tab in the same browser                  | On      |
| Desktop notification           | Another window on the same machine               | Opt-in  |
| Push notification              | Anywhere, even with no tab open                  | Opt-in  |
| Webhook (ntfy, Slack, Discord) | Anywhere, with no browser or subscription at all | Opt-in  |
| Discord bridge (two-way)       | Anywhere, and you can answer in a thread per tab | Opt-in  |
| Approvals Inbox                | One queue for Claude, Codex and DeepSeek prompts | Opt-in  |
| Phone overview                 | Phone home screen, NEEDS YOU section             | On      |
| Away Digest                    | Afterwards, as a summary                         | Opt-in  |

## Tab alerts

The tab itself changes state:

| State            | Meaning                                                  |
| ---------------- | -------------------------------------------------------- |
| Yellow, blinking | The agent is waiting for input from you.                 |
| Red, blinking    | A question or permission prompt is blocking the session. |

These are a steady colour with a pulse layered on top, not a blink to transparent, so a tab
needing attention looks that way at every point in the cycle.

They survive a reload. The alert state is re-seeded from the server on page load, so
reloading the dashboard while a permission dialog is blocking a session does not leave you
with a normal-looking tab.

For Claude sessions, these come from Claude Code's hooks and are precise about _why_ the
session stopped; DeepSeek Harness sessions report the same states themselves. Codex has no
hooks, but its dialogs are distinctive enough to read off the screen, so a Codex session
waiting on an approval, a question or the "Trust this folder?" prompt turns red too, and
clears a few seconds after you answer. For the other CLIs there are no hooks and no dialog
reading, so you get only the coarser working and idle state: read off the screen for
OpenCode, Gemini CLI, Pi, OMP and Antigravity, and unreliable for Grok Build, which
declares nothing Codeman can read it from.

## Unread completion and API notices

For Claude and Codex sessions, a confirmed completion or API failure appears in
the existing status on the home card. The session tab uses the same color: green
for **Completed**, orange for **Limit reached**, and red for authentication,
availability or other API errors.
Confirmation waits for 30 seconds with no active tools, background tasks or running
agents. An unanswered permission or question still keeps its action alert.

Unread cards rise in lists ordered by activity. Errors come first, then limits,
then completions, with the newest event first within each category. The cards
stay in their existing groups and phone sections. A collapsed tab group shows
the color of its highest-priority unread notice.

A confirmed event is marked as seen across connected devices if the session is
already in view, when you open it, or when you return to its window. Sessions
outside the current view keep their notices until seen. These notices work with
Telegram disabled.

Telegram alerts remain off by default. When enabled in **App Settings → Telegram**,
they use the same confirmation rules and send one line containing the event, session
description (or name), and server name. Alert languages are Portuguese, English and
Simplified Chinese; the **Send test** button sends a separate Telegram test message.

A completion is sent to Telegram only if it stays unseen for five minutes after its
notice appears: opening the session on any device, typing into it or sending a new
prompt cancels it. Limit, authentication and API failures are sent right after the
quiet period, even while the session is in view.

If Telegram refuses messages for more than 30 seconds (too many requests), the alerts of that time
are kept, one per session, and arrive as a single summary when it accepts messages again. An alert is
dropped when its session goes back to work, is seen on screen or is closed. A server restart loses them.

### One Telegram topic per session

**App Settings → Notifications → Telegram → One topic per session** (off by default) turns the
bot's private chat into a two-way view of your sessions. Turn on topic mode for the bot in
@BotFather first. It works only in the private chat with the bot, never in a group.

- Every open session gets a topic with the tab's description (or name), and a rename follows. A
  session started by another session gets its topic with its first alert. Shell tabs get none.
- Alerts go to the session's topic. A completion carries the CLI's last message and still waits for
  the five unseen minutes above. A permission or question is sent at once, with the screen; answer it
  with the option's number.
- The answer to something you sent from Telegram comes back about 10 seconds after the agent
  finishes, even with the session open on a screen: the five unseen minutes apply only to prompts
  sent from Codeman.
- What you write in the topic is typed into the session as one line. A voice message is transcribed
  (Groq first, Deepgram if that fails) and the bot shows what it heard. Photos and files up to 20 MB
  are saved in `.codeman-telegram/` in the session's folder and their paths are typed.
- **A topic you create yourself opens a session**, and so does a message in the main chat, whose
  session gets a new topic. The bot offers Claude Code and Codex (when installed), then your cases;
  answer each with its number (`0` goes back). The session starts in the case's folder with the same
  settings as the Run button, takes the topic's name, and your first message is typed into it once it
  is ready. Not available in multi-user mode.
- **Closing a session deletes its topic, with its history, and deleting a topic closes its session**
  even if the agent is working. Telegram does not tell bots about a deleted topic, so the session
  closes when Codeman next posts there, which may be never: use the command below to close it at once.
  If every topic disappears at once, no session is closed.
  The topic is renamed to `✅ Closed · <name>` (in the alert language) just before it is deleted, because
  a Telegram app can keep showing a deleted topic, empty. Delete it there if it stays.
- **Commands**, in the alert language; the bot's menu lists them:

  | Portuguese          | English, Chinese | What it does                                                                   |
  | ------------------- | ---------------- | ------------------------------------------------------------------------------ |
  | `/sessoes`          | `/sessions`      | Open sessions: waiting for you, working or idle, and for how long              |
  | `/status`           | `/status`        | Model, context used and idle time of this session                              |
  | `/tela`             | `/screen`        | The agent's last answer                                                        |
  | `/parar`            | `/stop`          | Interrupts the agent (Esc); the session stays open                             |
  | `/nova [title]`     | `/new [title]`   | Opens a session: choose the agent and the case                                 |
  | `/compactar`        | `/compact`       | Summarizes the conversation to free context                                    |
  | `/limpar`           | `/clear`         | Starts a new conversation, after a confirmation                                |
  | `/modelo [name]`    | `/model [name]`  | Changes the model; Claude Code also keeps it for new sessions                  |
  | `/renomear <name>`  | `/rename <name>` | Renames the session and its topic                                              |
  | `/silenciar [time]` | `/mute [time]`   | Pauses this session's alerts (`30m`, `2h`, `1d`; 1 hour if empty, `0` ends it) |
  | `/retomar`          | `/resume`        | Reopens a session closed in the last 7 days, with its conversation             |
  | `/uso`              | `/usage`         | Claude Code and Codex usage                                                    |
  | `/fechar`           | `/close`         | Closes the session and deletes its topic; also deletes a topic left behind     |
  | `/ajuda`            | `/help`          | Lists the commands                                                             |

  Any other `/command` is typed into the session. When the bot asks something, answer with the number;
  words go to the agent and drop the question. Sessions, new, resume, usage and help also work in the main
  chat. Compact, clear and model wait for the agent to be idle. Codex shows its own list of models: answer
  with the number. While a session is muted, what you ask from Telegram is still answered. While Telegram
  refuses the bot's messages, it reacts with 👀 instead of answering.

- **Plan usage in Telegram** (App Settings → Notifications → Telegram) chooses whether the usage command
  shows how much of each limit is used or how much remains. The color follows what is used either way.
- A reply that waited more than 10 minutes because Codeman was down is not typed.

Only one program can read a bot's messages, so use a separate bot for each Codeman server. Whoever
controls your Telegram account can type into agents that run commands: turn on two-step verification.

Transcription reads its keys from the server's environment: `CODEMAN_GROQ_API_KEY_FILE` or
`GROQ_API_KEY`, and `CODEMAN_DEEPGRAM_API_KEY_FILE` or `DEEPGRAM_API_KEY`.

## Window title and OS notifications

The browser tab title is prefixed `codeman:<host>`, so several Codeman instances across
several machines stay distinguishable at a glance. Override the hostname with
`codeman web --title-hostname <name>`.

Desktop notifications use the same prefix. Enable them in **App Settings → Notifications**.

## Push notifications

Push reaches your phone with **no Codeman tab open at all**, which is the only option that
works while you are actually away.

Setup:

1. Open Codeman over **HTTPS**. Web push requires a secure context. Tailscale gives you real
   HTTPS; `--https` gives you a self-signed certificate; plain HTTP over a LAN address will
   not work.
2. **App Settings → Notifications → Subscribe**, and accept the browser prompt.
3. On **iOS**, add Codeman to your home screen first. Safari only delivers web push to
   installed web apps, not to tabs.

Once subscribed, a blocking prompt reaches your phone even from a locked screen.

## Discord bridge: answer from your phone

A webhook is one-way. To also **reply** to a blocked agent, use the [Discord Bridge](Discord-Bridge): a
thread per tab, your reply typed into that tab, files in both directions.

## Webhooks: ntfy, Slack, Discord

**Opt-in, off by default. One channel for the whole server.**

Push needs a browser that subscribed once. A webhook needs nothing on the client side: the
server itself posts each alert to an ntfy topic, a Slack or Discord incoming webhook, or any
URL as plain JSON. That makes it the option for a headless box nobody has opened in a browser,
and for a team channel.

It carries the same events as push: permission prompts, questions, idle sessions, session
errors, blocked respawns, a stopped crash loop and Ralph task completion. "Response complete"
is included only when **Which events** is set to **Everything**; the default, **Needs
attention**, skips it. A session that is watching its own work stays quiet here too.

Setup, in **App Settings → Notifications → Webhook**:

1. Pick the **Service**. ntfy gets a title, a priority and a tag per urgency; Slack and
   Discord get a bold title line; **Generic JSON** posts `{ event, title, body, urgency,
sessionId, sessionName, host, at }`.
2. Paste the **Webhook URL** and turn on **Send alerts to a webhook**.
3. Press **Save**, either the group's own button or the main Settings Save, then **Send test**.
   Send test saves anything you changed first, so it always tests what is on screen.

The status line under the group shows the last delivery: when it worked, or why it did not
(an HTTP status, a timeout, a refused connection).

Behaviour worth knowing:

- **The URL is a secret.** Anyone holding a Slack or Discord webhook URL can post as it, and
  anyone who knows an ntfy topic can read it. Codeman keeps it in its own file,
  `~/.codeman/webhook.json` (readable by its owner only), never in the shared settings, and
  never shows it again: once saved, the box is empty and the hint shows only the scheme and
  host. Paste a new URL to replace it, or press **Remove URL** to delete it from the server
  (which also turns the channel off).
- **On public ntfy.sh, pick a long random topic.** Topics there are not private; the name is
  the only thing keeping strangers out.
- **Local targets work.** A self-hosted ntfy on your LAN or on the same machine is fine.
  Link-local and cloud-metadata addresses are refused, both when you save and when the
  message is sent, and redirects are not followed.
- **Repeats are folded.** The same event for the same session within three seconds is sent
  once, so a flapping prompt cannot flood a channel.
- **Multi-user mode: admins only, and it sees everything.** Only an admin can see or change
  the webhook, and it receives every user's session events (session names, tool names, error
  text). Point it somewhere every user would be comfortable with.

## The Approvals Inbox

**Opt-in, off by default. Claude sessions, plus DeepSeek Harness sessions, whose terminal
front door reports its prompts to Codeman, and Codex sessions, whose dialogs Codeman reads
off the screen.** DeepSeek and Codex cards are alerts: they say "Answer in the terminal" and
carry no answer buttons, because Codeman cannot verify a keystroke into those dialogs.

One queue of the prompts currently waiting on a human, across all your sessions, with the
Claude ones answerable in place. When you have eight workers running, this is the difference
between checking eight tabs and checking one list.

Turn it on in **App Settings**. Surfaces:

- **A header bell** with a count, hidden entirely while the count is zero. Never shown on
  phones.
- **A drawer** listing each waiting card.
- **NEEDS YOU strips** at the top of the phone overview home screen.

Each card shows the session, the case, and the captured prompt with its options. Answering
sends the keystroke into the session for you: a digit for a menu choice, Escape to decline,
or free text for an idle prompt.

Behaviour worth knowing:

- **One item per session.** A newer prompt supersedes the older one, because the older one
  is no longer on screen.
- **Menu answers are validated against the live screen.** Codeman re-captures the pane before
  sending, and refuses with a conflict if the dialog is no longer there. Otherwise your
  keystroke would land in the composer as stray text.
- **Permission and question items clear only on definitive signals**: the turn ending, the
  dialog completing, an answer, a supersede, the session exiting, or a 12 hour timeout. A
  Codex item also clears a few seconds after its dialog leaves the screen, and a DeepSeek
  Harness item when the harness reports it is working again. They do not clear on a
  heuristic "looks busy again" signal, because that signal is wrong often enough to lose a
  real prompt.
- **In memory only.** Restarting the server clears the queue; the prompts themselves are
  still sitting in the sessions.

### Approve and Deny from the notification

With the inbox enabled, push notifications for a Claude permission prompt carry **Approve**
and **Deny** buttons. Those are handled by the service worker directly, so they work with no
tab open: tap Approve on a locked phone and the agent continues. A Codex or DeepSeek Harness
notification carries no Approve or Deny, since those dialogs are answered in the terminal.

With the inbox off, the buttons are stripped from the notification payload entirely rather
than being shown and failing.

## When a session is watching its own work

An agent that starts a monitor, puts a shell in the background or hands a task to a cloud
session is told by its CLI to end the turn and wait to be notified. The pane then goes
quiet, and the CLI's idle notification arrives about a minute later — for a session that
wants nothing from you.

Codeman reads what the CLI prints about its own background work and treats that prompt
differently. It raises no tab alert, no desktop notification and no push, the session stays
out of NEEDS YOU on every surface, and the row wears a blue **watching** badge instead. Hover
it, or read it on a phone through your screen reader, and it says what is running: "1
monitor", "2 shells", "1 background terminal".

The prompt itself is not thrown away. It sits in the Approvals drawer as an ordinary card,
still answerable, with a line reading "quiet, watching 1 monitor" where a card you had
already looked at would say nothing. The next time that session goes quiet for an ordinary
reason, it alerts you exactly as before.

Two limits are worth knowing. A permission prompt or a question dialog still goes red
whatever else the agent started, because that one blocks it outright. A question asked in
plain prose is not a dialog, so an agent that starts a monitor and then writes "which branch
should I target?" is quiet along with the rest — check a watching session yourself if it has
been quiet longer than the work it is waiting for should take.

An agent waiting for your comments on an artifact it published never counts as watching.
Claude shows that as "1 Artifact comment monitor", but the agent hears nothing until you
comment, so the session alerts you like any other quiet session.

## The phone overview

On phones, tapping the "C" logo gives a session overview with **NEEDS YOU** first, then
current sessions, then past ones. Rows use the same language as the tab strip: a green dot
when fine, pulsing while working, yellow when waiting for input, red when a question is
pending.

With the Approvals Inbox on, answer strips let you resolve a Claude permission or question
dialog straight from the home screen without opening the session. A Codex or DeepSeek
Harness strip offers **Answer in terminal** instead, which opens the session.

## The Away Digest

Retrospective rather than live: what happened while you were gone, aggregated from the
lifecycle log, run summaries, live sessions, token statistics, and recent subagents.

It is the morning-after view for an overnight run. Enable its header button in
**App Settings → Header & Panels**.

## Recommended setup for unattended runs

1. HTTPS access, ideally Tailscale. See [Remote Access](Remote-Access).
2. Push notifications subscribed, with Codeman installed to the home screen on iOS, or a
   webhook to ntfy if no browser will ever be open.
3. Approvals Inbox on.
4. Auto-resume on usage limit on, for each session you leave running. See
   [Keeping Agents Running](Keeping-Agents-Running).

That combination means a blocking question wakes your phone and can be answered in two taps
from the lock screen.

## Gotchas

- **No push over plain HTTP.** It is a browser requirement, not a Codeman one. A webhook
  has no such requirement, since the server sends it.
- **iOS needs the home screen install.** A Safari tab will never receive push.
- **The bell is invisible at zero.** That is deliberate, not a broken setting.
- **Approvals need real signals.** They are built on hook events, which Claude emits and
  DeepSeek Harness reports itself, and on Codex's dialogs as its screen shows them; the
  other CLIs give neither.
- **A stale menu answer is refused, not sent.** If you answer a card for a dialog that has
  since gone away, Codeman declines rather than typing a digit into the composer.

## Read next

- [Keeping Agents Running](Keeping-Agents-Running) - what to configure before walking away.
- [Mobile Guide](Mobile-Guide) - the phone surfaces in full.
- [Settings Reference](Settings-Reference) - where each of these toggles lives.
