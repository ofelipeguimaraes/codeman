/**
 * @fileoverview Conversation view: under the ChatGPT-like and Claude-like skins the
 * active session is shown the way those web apps show a chat, IN PLACE OF the
 * terminal, on desktop and phone alike, without losing anything the terminal shows.
 *
 * Why a separate view: a terminal is a grid of fixed-width cells, so a proportional
 * face (ChatGPT's system sans, Claude's serif) can never look like the site inside
 * it. The conversation is read from the CLI's own transcript through
 * `GET /api/sessions/:id/last-response?context=full` (the Response Viewer's reader;
 * nothing new on the server) and drawn as HTML.
 *
 * Nothing the terminal shows is lost:
 * - The real terminal keeps running UNDER the view at its normal size (the view is
 *   an absolute layer inside `.terminal-wrap`). It is never resized for this, so the
 *   PTY geometry (#464) is exactly what it would be without the view.
 * - The status strip under the composer is READ OFF THAT TERMINAL'S SCREEN
 *   (`_readTerminalChrome()`): the lines under the CLI's composer (model, tokens,
 *   context, permission mode, "until auto-compact", a user's own statusline...) and
 *   the agent's working line ("✻ Cogitating… (12s · esc to interrupt)"). Whatever the
 *   CLI prints there is shown verbatim, so a new field needs no change here.
 * - While the agent works, the conversation ends in an activity row carrying its
 *   live working line ("✻ Cogitating…"); tapping it opens a card INSIDE the
 *   conversation with a read-only mini terminal: the screen above the CLI's
 *   composer, mirrored as text from the real terminal on every render. A permission
 *   prompt or question (`permission_prompt` / `elicitation_dialog`, via
 *   `updateTabAlertFromHooks`) opens the card by itself with the dialog in it and a
 *   button to answer in the terminal.
 * - "Terminal" in the view's header lifts the view away entirely; a pill brings it back.
 * - The composer attaches like the terminal does: a button, paste and drop go
 *   through image-input.js (`_admitPromptAttachments`, `_uploadAndInsertImages`
 *   with `insert: false`) and the uploaded paths ride the prompt; dictation lands
 *   in the composer (voice-input.js `_insertText` asks `insertReadingPaneText`).
 *
 * Scope: only the four product-inspired skins (`READING_PANE_SKINS`); every other
 * skin is untouched. Never for a shell session (no transcript). Terminal-vs-view is
 * per-device localStorage (`codeman:readingPaneHidden`), never a settings key.
 *
 * Reads only while shown: on show, session switch, the active session's
 * transcript events, `session:idle` and `hook:stop` (debounced), and every
 * `READING_PANE_POLL_MS` while the session is busy. The strip follows the
 * terminal's own renders (throttled), with no request.
 *
 * The composer sends through `POST /api/sessions/:id/input` with `useMux: true`
 * (one bracketed paste plus Enter, multi-line kept), the route every typed prompt
 * takes. Model output is rendered only through `_buildResponseViewerMessage`
 * (marked + DOMPurify); prompts and screen lines go in as textContent.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency app.js (activeSessionId, sessions, terminal, pendingHooks, _buildResponseViewerMessage, _bindResponseViewerInteractions, showToast)
 * @loadorder after app.js
 */

const READING_PANE_SKINS = {
  'chatgpt-like-light': 'chatgpt',
  'chatgpt-like-dark': 'chatgpt',
  'claude-like-light': 'claude',
  'claude-like-dark': 'claude',
};
const READING_PANE_POLL_MS = 4000;
const READING_PANE_DEBOUNCE_MS = 400;
const READING_PANE_MAX_MESSAGES = 120;
const READING_PANE_HIDDEN_KEY = 'codeman:readingPaneHidden';
/** Lines of the CLI's screen the live card mirrors. */
const READING_PANE_LIVE_LINES = 18;
/** Rows of scrollback above the screen the live card may reach into. */
const READING_PANE_LIVE_SCROLLBACK = 40;
/** A prompt upload (image-input.js / paste-image route) named in a prompt's text. */
const READING_PANE_UPLOAD_PATH = /(?:^|\s)(\/\S*\/\.codeman-uploads\/paste-[^\s/]+)(?=\s|$)/g;
/** Wrapper tags a CLI writes around pasted text (Claude Code's `<pasted_content id=…>`). */
const READING_PANE_PASTE_TAG = /<\/?pasted_content\b[^>]*>/g;
/** A horizontal rule in a CLI's chrome: a long run of box-drawing dashes. */
const READING_PANE_RULE = /[─━═]{12,}/;
/** A working line: a spinner glyph, a verb and an ellipsis, or an interrupt hint. */
const READING_PANE_WORKING = /^[✻✽✶✳✢✺✹·*⏺◐◓◑◒⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏•]\s*\S.*(…|\.\.\.)|(esc|ctrl\+c) to interrupt/i;

Object.assign(CodemanApp.prototype, {
  /** The site the current skin imitates ('chatgpt' | 'claude'), or '' for every other skin. */
  _readingPaneSkin() {
    const skin = document.documentElement.dataset.skin || '';
    return Object.prototype.hasOwnProperty.call(READING_PANE_SKINS, skin) ? READING_PANE_SKINS[skin] : '';
  },

  _readingPaneHiddenByUser() {
    try {
      return localStorage.getItem(READING_PANE_HIDDEN_KEY) === '1';
    } catch {
      return false;
    }
  },

  /** Whether the view CAN show for the active session (skin and CLI), ignoring the user's choice. */
  _readingPaneEligible() {
    if (!this._readingPaneSkin()) return false;
    const session = this.sessions?.get(this.activeSessionId);
    if (!session) return false;
    return session.mode !== 'shell';
  },

  /** Show or hide the view, the return pill and the header button to match skin, session and choice. */
  refreshReadingPane() {
    const pane = document.getElementById('readingPane');
    if (!pane) return;
    const site = this._readingPaneSkin();
    const eligible = this._readingPaneEligible();
    const show = eligible && !this._readingPaneHiddenByUser();
    const button = document.querySelector('.btn-reading-pane');
    if (button) {
      button.classList.toggle('btn-reading-pane--hidden', !site);
      button.setAttribute('aria-pressed', String(show));
    }
    const pill = document.getElementById('readingPaneReturn');
    if (pill) pill.hidden = !(eligible && !show);
    pane.dataset.site = site || '';
    const input = document.getElementById('readingPaneInput');
    if (input) input.placeholder = site === 'claude' ? 'Reply…' : 'Ask anything';
    this._hookReadingPaneTerminal();
    if (pane.hidden === !show) {
      if (show) {
        this._scheduleReadingPaneLoad(0);
        this._scheduleReadingPaneChrome(0);
      }
      return;
    }
    pane.hidden = !show;
    if (show) {
      this._growReadingPaneInput?.();
      this._readingPaneSignature = '';
      this._scheduleReadingPaneLoad(0);
      this._scheduleReadingPaneChrome(0);
      this._startReadingPanePoll();
    } else {
      this._stopReadingPanePoll();
    }
  },

  /** Conversation <-> full terminal for this device (header button, the view's "Terminal", the pill). */
  toggleReadingPane() {
    const hide = !this._readingPaneHiddenByUser();
    try {
      if (hide) localStorage.setItem(READING_PANE_HIDDEN_KEY, '1');
      else localStorage.removeItem(READING_PANE_HIDDEN_KEY);
    } catch {
      /* private mode: the toggle still applies for this page */
    }
    this.refreshReadingPane();
    if (hide) this.terminal?.focus?.();
  },

  /** Open or close the live activity card in the conversation. */
  toggleReadingPaneLive() {
    this._readingPaneLiveOpen = !this._readingPaneLiveOpen;
    this._readingPaneLiveAuto = false;
    this._renderReadingPaneChrome();
    if (this._readingPaneLiveOpen) this._scrollReadingPaneToBottom();
  },

  /** A dialog the agent is waiting on opens the live card; an auto-opened card closes once answered. */
  onReadingPaneHooks(sessionId) {
    if (sessionId !== this.activeSessionId || !this._readingPaneVisible()) return;
    const waiting = this._readingPaneWaiting();
    if (waiting && !this._readingPaneLiveOpen) {
      this._readingPaneLiveOpen = true;
      this._readingPaneLiveAuto = true;
      this._scrollReadingPaneToBottom();
    } else if (!waiting && this._readingPaneLiveAuto) {
      this._readingPaneLiveOpen = false;
      this._readingPaneLiveAuto = false;
    }
    this._scheduleReadingPaneChrome(0);
  },

  _scrollReadingPaneToBottom() {
    const body = document.getElementById('readingPaneBody');
    if (body) requestAnimationFrame(() => (body.scrollTop = body.scrollHeight));
  },

  _readingPaneWaiting() {
    const hooks = this.pendingHooks?.get(this.activeSessionId);
    return !!hooks && (hooks.has('permission_prompt') || hooks.has('elicitation_dialog'));
  },

  _readingPaneVisible() {
    const pane = document.getElementById('readingPane');
    return !!pane && !pane.hidden;
  },

  _scheduleReadingPaneLoad(delay = READING_PANE_DEBOUNCE_MS) {
    if (!this._readingPaneVisible()) return;
    clearTimeout(this._readingPaneTimer);
    this._readingPaneTimer = setTimeout(() => this._loadReadingPane(), delay);
  },

  _startReadingPanePoll() {
    if (this._readingPanePollTimer) return;
    this._readingPanePollTimer = setInterval(() => {
      if (!this._readingPaneVisible() || document.visibilityState === 'hidden') return;
      const session = this.sessions?.get(this.activeSessionId);
      if (session && session.status === 'busy') this._loadReadingPane();
    }, READING_PANE_POLL_MS);
  },

  _stopReadingPanePoll() {
    clearInterval(this._readingPanePollTimer);
    this._readingPanePollTimer = null;
    clearTimeout(this._readingPaneTimer);
  },

  async _loadReadingPane() {
    const sessionId = this.activeSessionId;
    if (!sessionId || !this._readingPaneVisible() || this._readingPaneLoading) return;
    this._readingPaneLoading = true;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/last-response?context=full`);
      const data = (await res.json())?.data ?? {};
      if (sessionId !== this.activeSessionId) return;
      let messages = (Array.isArray(data.messages) ? data.messages : []).filter(
        (msg) =>
          msg && (msg.role === 'user' || msg.role === 'assistant') && typeof msg.text === 'string' && msg.text.trim()
      );
      if (!messages.length && typeof data.text === 'string' && data.text.trim()) {
        messages = [{ role: 'assistant', text: data.text }];
      }
      if (messages.length > READING_PANE_MAX_MESSAGES) messages = messages.slice(-READING_PANE_MAX_MESSAGES);
      const pending = (Array.isArray(data.pending) ? data.pending : []).filter(
        (q) => typeof q === 'string' && q.trim()
      );
      this._renderReadingPane(sessionId, messages, pending);
    } catch (err) {
      console.warn('[ReadingPane] read failed:', err);
    } finally {
      this._readingPaneLoading = false;
    }
  },

  _renderReadingPane(sessionId, messages, pending = []) {
    const body = document.getElementById('readingPaneBody');
    if (!body) return;
    const signature = `${sessionId}\u0000${messages.length}\u0000${messages
      .map((m) => `${m.role}:${m.text.length}:${m.text.slice(-64)}`)
      .join('\u0001')}\u0000${pending.join('\u0001')}`;
    if (signature === this._readingPaneSignature) return;
    const sameSession = this._readingPaneSessionId === sessionId;
    const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 80;
    this._readingPaneSignature = signature;
    this._readingPaneSessionId = sessionId;

    const column = document.createElement('div');
    column.className = 'reading-pane-column';
    if (!messages.length && !pending.length) {
      const empty = document.createElement('div');
      empty.className = 'reading-pane-empty';
      empty.textContent = this._readingPaneSkin() === 'claude' ? 'How can I help you today?' : 'What can I help with?';
      column.appendChild(empty);
    } else {
      const agentLabel = this._getResponseViewerAgentLabel?.() || 'Assistant';
      let previous = null;
      for (const msg of messages) {
        const continuation =
          !!previous && previous.role === msg.role && typeof msg.turn === 'number' && previous.turn === msg.turn;
        if (msg.role === 'user') {
          column.appendChild(this._buildReadingPaneUserMessage(msg.text));
        } else {
          column.appendChild(
            this._buildResponseViewerMessage(msg.text, 'assistant', agentLabel, { ...msg, continuation })
          );
        }
        previous = msg;
      }
    }
    // Prompts Claude Code holds in its queue until the turn ends, as the terminal
    // shows them above its composer.
    for (const text of pending) column.appendChild(this._buildReadingPaneUserMessage(text, { queued: true }));
    body.replaceChildren(column, this._readingPaneLiveElement());
    this._bindResponseViewerInteractions(column);
    if (!sameSession || nearBottom) body.scrollTop = body.scrollHeight;
  },

  /**
   * A prompt as the sites draw it: a plain-text bubble, never markdown. Paste
   * wrapper tags are dropped (their text kept), and the upload paths an attachment
   * put on the prompt become attachment chips (an image thumbnail inside the
   * workspace) above the bubble, opening the file preview.
   */
  _buildReadingPaneUserMessage(raw, { queued = false } = {}) {
    const { text, uploads } = this._splitReadingPanePrompt(raw);
    const row = document.createElement('div');
    row.className = 'rv-message rv-msg-user reading-pane-user';
    if (queued) row.classList.add('reading-pane-user--queued');
    if (uploads.length) {
      const files = document.createElement('div');
      files.className = 'rp-prompt-files';
      for (const path of uploads) files.appendChild(this._buildReadingPaneUploadChip(path));
      row.appendChild(files);
    }
    if (text) {
      const bubble = document.createElement('div');
      bubble.className = 'reading-pane-bubble';
      bubble.dir = 'auto';
      bubble.textContent = text;
      row.appendChild(bubble);
    }
    if (queued) {
      const tag = document.createElement('div');
      tag.className = 'rp-queued-tag';
      tag.textContent = 'Queued · sent when the agent finishes';
      row.appendChild(tag);
    }
    return row;
  },

  /** Pure: a prompt's display text (paste tags dropped, uploads taken out) and its upload paths. */
  _splitReadingPanePrompt(raw) {
    const uploads = [];
    const text = String(raw ?? '')
      .replace(READING_PANE_PASTE_TAG, '')
      .replace(READING_PANE_UPLOAD_PATH, (_m, path) => {
        uploads.push(path);
        return ' ';
      })
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    return { text, uploads };
  },

  _buildReadingPaneUploadChip(path) {
    const sessionId = this.activeSessionId;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'rp-prompt-file';
    chip.title = path;
    chip.addEventListener('click', () => this.openFilePreview?.(path, sessionId));
    const name = path.split('/').pop() || path;
    const isImage = /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(name);
    // file-raw is workspace-confined; anything it would refuse gets the plain chip.
    const inWorkspace = this._isExternalPreviewPath?.(path, sessionId) === false;
    if (isImage && inWorkspace && !this.sessions?.get(sessionId)?.remote) {
      const img = document.createElement('img');
      img.alt = name;
      img.loading = 'lazy';
      img.src = CodemanBase.url(
        `/api/sessions/${encodeURIComponent(sessionId)}/file-raw?path=${encodeURIComponent(path)}`
      );
      chip.classList.add('rp-prompt-file--image');
      chip.appendChild(img);
    } else {
      const label = document.createElement('span');
      label.textContent = name.replace(/^paste-\d+-[0-9a-f]+-?/, '') || name;
      chip.appendChild(label);
    }
    return chip;
  },

  // ── Terminal chrome (status strip) ──────────────────────────────────────

  /** Follow the main terminal's renders, re-attaching if the terminal object was replaced. */
  _hookReadingPaneTerminal() {
    const term = this.terminal;
    if (!term || this._readingPaneHookedTerminal === term || typeof term.onRender !== 'function') return;
    this._readingPaneHookedTerminal = term;
    term.onRender(() => this._scheduleReadingPaneChrome());
  },

  _scheduleReadingPaneChrome(delay = 150) {
    if (!this._readingPaneVisible()) return;
    if (this._readingPaneChromeTimer && delay > 0) return;
    clearTimeout(this._readingPaneChromeTimer);
    this._readingPaneChromeTimer = setTimeout(() => {
      this._readingPaneChromeTimer = null;
      this._renderReadingPaneChrome();
    }, delay);
  },

  /**
   * Read the CLI's chrome off the bottom of the terminal's screen: the agent's
   * working line and every line under its composer. The composer is the band
   * between the two lowest horizontal rules; with no such band (a dialog on screen,
   * a CLI that draws none) the last two non-empty lines stand in for the footer.
   * Pure over the screen lines, so it is tested without a terminal.
   */
  _readTerminalChrome(lines) {
    const rows = (lines || []).map((l) => String(l ?? '').replace(/\s+$/, ''));
    let last = rows.length - 1;
    while (last >= 0 && !rows[last].trim()) last--;
    if (last < 0) return { working: '', footer: [], screen: [] };
    const rules = [];
    for (let y = last; y >= Math.max(0, last - 30) && rules.length < 2; y--) {
      if (READING_PANE_RULE.test(rows[y])) rules.push(y);
    }
    let footer;
    let aboveComposer;
    if (rules.length === 2) {
      footer = rows.slice(rules[0] + 1, last + 1).filter((l) => l.trim());
      aboveComposer = rules[1] - 1;
    } else {
      footer = rows
        .slice(0, last + 1)
        .filter((l) => l.trim())
        .slice(-2);
      aboveComposer = -1;
    }
    let working = '';
    for (let y = aboveComposer, seen = 0; y >= 0 && y >= aboveComposer - 4 && seen < 3; y--) {
      const text = rows[y].trim();
      if (!text) continue;
      seen++;
      if (READING_PANE_WORKING.test(text)) {
        working = text;
        break;
      }
    }
    // The live card: the screen above the composer (or all of it while a dialog
    // stands in for the composer), trailing blank rows dropped.
    let end = rules.length === 2 ? rules[1] - 1 : last;
    while (end >= 0 && !rows[end].trim()) end--;
    const screen = [];
    for (let y = end; y >= 0 && screen.length < READING_PANE_LIVE_LINES; y--) {
      // One blank row is spacing; a run of them is an empty screen, not content.
      if (!rows[y].trim() && (!screen.length || !screen[0].trim())) continue;
      screen.unshift(rows[y]);
    }
    return { working, footer: footer.map((l) => l.trim()).slice(0, 4), screen };
  },

  _terminalScreenLines() {
    const term = this.terminal;
    const buf = term?.buffer?.active;
    if (!buf) return [];
    const base = buf.baseY ?? 0;
    const from = Math.max(0, base - READING_PANE_LIVE_SCROLLBACK);
    const lines = [];
    for (let y = from; y < base + (term.rows || 0); y++) {
      lines.push(buf.getLine(y)?.translateToString(true) ?? '');
    }
    return lines;
  },

  /** The activity row and its card, kept across re-renders of the conversation. */
  _readingPaneLiveElement() {
    if (this._readingPaneLive) return this._readingPaneLive;
    const wrap = document.createElement('div');
    wrap.className = 'rp-live';
    wrap.hidden = true;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'rp-activity';
    row.dataset.state = 'idle';
    row.setAttribute('aria-expanded', 'false');
    row.title = 'Show what the agent is doing';
    row.addEventListener('click', () => this.toggleReadingPaneLive());
    const dot = document.createElement('span');
    dot.className = 'rp-activity-dot';
    const text = document.createElement('span');
    text.className = 'rp-activity-text';
    const chevron = document.createElement('span');
    chevron.className = 'rp-activity-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    row.append(dot, text, chevron);
    const card = document.createElement('div');
    card.className = 'rp-live-card';
    card.hidden = true;
    const screen = document.createElement('pre');
    screen.className = 'rp-live-screen';
    const answer = document.createElement('button');
    answer.type = 'button';
    answer.className = 'rp-live-answer';
    answer.textContent = 'Answer in the terminal';
    answer.addEventListener('click', () => this.toggleReadingPane());
    card.append(screen, answer);
    wrap.append(row, card);
    this._readingPaneLive = wrap;
    return wrap;
  },

  _renderReadingPaneChrome() {
    const footerEl = document.getElementById('readingPaneFooter');
    if (!footerEl) return;
    const live = this._readingPaneLiveElement();
    const session = this.sessions?.get(this.activeSessionId);
    const { working, footer, screen } = this._readTerminalChrome(this._terminalScreenLines());
    const waiting = this._readingPaneWaiting();
    const busy = !!working || session?.status === 'busy';
    const row = live.querySelector('.rp-activity');
    const label = live.querySelector('.rp-activity-text');
    if (waiting) {
      row.dataset.state = 'waiting';
      label.textContent = 'Waiting for your answer';
    } else if (busy) {
      row.dataset.state = 'working';
      label.textContent = working || 'Thinking…';
    } else {
      row.dataset.state = 'idle';
    }
    // The row shows only while there is something to watch; the card only while open.
    live.hidden = !waiting && !busy;
    if (live.hidden && !this._readingPaneLiveAuto) this._readingPaneLiveOpen = false;
    const open = !live.hidden && !!this._readingPaneLiveOpen;
    row.setAttribute('aria-expanded', String(open));
    const card = live.querySelector('.rp-live-card');
    card.hidden = !open;
    live.querySelector('.rp-live-answer').hidden = !waiting;
    if (open) {
      const pre = live.querySelector('.rp-live-screen');
      const textNow = screen.join('\n');
      if (pre.textContent !== textNow) pre.textContent = textNow;
    }

    const key = footer.join('\n');
    if (key === this._readingPaneFooterKey) return;
    this._readingPaneFooterKey = key;
    footerEl.replaceChildren(...footer.map((line) => this._buildReadingPaneStatusLine(line)));
  },

  /**
   * One status line of the CLI, set in the conversation's own face: the line is
   * split into its fields (runs of 2+ spaces, " · ", " | "), a parenthesised key
   * hint is kept but muted, and the permission mode is tinted. Nothing is dropped.
   */
  _buildReadingPaneStatusLine(line) {
    const row = document.createElement('div');
    row.className = 'rp-status';
    const fields = String(line)
      .split(/\s{2,}|\s+[·|]\s+/)
      .map((f) => f.trim())
      .filter(Boolean);
    for (const field of fields) {
      const item = document.createElement('span');
      item.className = 'rp-status-item';
      if (/bypass permissions|dangerously|yolo/i.test(field)) item.classList.add('rp-status-item--danger');
      else if (/accept edits|auto-accept|plan mode/i.test(field)) item.classList.add('rp-status-item--mode');
      const match = field.match(/^(.*?)\s*(\([^()]*\))\s*$/);
      const main = document.createElement('span');
      main.textContent = (match ? match[1] : field).replace(/^[⏵▶►»]+\s*/, '');
      item.appendChild(main);
      if (match && match[1]) {
        const hint = document.createElement('span');
        hint.className = 'rp-status-hint';
        hint.textContent = match[2];
        item.appendChild(hint);
      }
      row.appendChild(item);
    }
    return row;
  },

  // ── Composer ────────────────────────────────────────────────────────────

  _initReadingPaneComposer() {
    const input = document.getElementById('readingPaneInput');
    const send = document.getElementById('readingPaneSend');
    if (!input || input.dataset.bound) return;
    input.dataset.bound = '1';
    const grow = () => {
      send?.toggleAttribute('disabled', !input.value.trim() && !this._readingPaneAttachments?.length);
      // Measured only while laid out: a hidden view reports scrollHeight 0.
      if (!input.offsetParent) return;
      input.style.height = 'auto';
      input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
    };
    this._growReadingPaneInput = grow;
    input.addEventListener('input', grow);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        this.sendReadingPanePrompt();
      }
    });
    send?.addEventListener('click', () => this.sendReadingPanePrompt());
    input.addEventListener('paste', (event) => {
      const files = Array.from(event.clipboardData?.files || []);
      if (!files.length) return;
      const text = event.clipboardData?.getData('text/plain') || '';
      const media = this._admitPromptAttachments?.(files, { textPasted: !!text }) || [];
      if (!media.length) return;
      event.preventDefault();
      this._attachToReadingPane(media);
    });
    const pane = document.getElementById('readingPane');
    pane?.addEventListener('dragover', (event) => {
      if (!event.dataTransfer?.types?.includes('Files')) return;
      event.preventDefault();
      pane.classList.add('reading-pane--drop');
    });
    pane?.addEventListener('dragleave', (event) => {
      if (!pane.contains(event.relatedTarget)) pane.classList.remove('reading-pane--drop');
    });
    pane?.addEventListener('drop', (event) => {
      pane.classList.remove('reading-pane--drop');
      const files = Array.from(event.dataTransfer?.files || []);
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();
      this._attachToReadingPane(this._admitPromptAttachments?.(files) || []);
    });
    document.getElementById('readingPaneAttach')?.addEventListener('click', () => {
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.multiple = true;
      // The toolbar Attach input is the one list of what the server takes.
      picker.accept = document.getElementById('attachFileInput')?.getAttribute('accept') || 'image/*';
      picker.addEventListener('change', () => {
        this._attachToReadingPane(this._admitPromptAttachments?.(Array.from(picker.files || [])) || []);
      });
      picker.click();
    });
    document.getElementById('readingPaneMic')?.addEventListener('click', () => {
      if (typeof VoiceInput === 'undefined') return;
      VoiceInput._targetSessionId = this.activeSessionId;
      VoiceInput.toggle();
    });
    grow();
  },

  /** Upload picked/pasted/dropped files to the active session and hold them as chips until send. */
  async _attachToReadingPane(files) {
    const sessionId = this.activeSessionId;
    if (!files.length || !sessionId || typeof this._uploadAndInsertImages !== 'function') return;
    const paths = await this._uploadAndInsertImages(files, { insert: false, sessionId });
    if (!paths.length || sessionId !== this.activeSessionId) return;
    this._readingPaneAttachments = [...(this._readingPaneAttachments || []), ...paths];
    // Uploads return in selection order; when none failed, the picked names label them.
    if (paths.length === files.length) {
      this._readingPaneAttachmentNames ||= new Map();
      paths.forEach((path, i) => this._readingPaneAttachmentNames.set(path, files[i].name || ''));
    }
    this._renderReadingPaneAttachments();
    this._growReadingPaneInput?.();
    document.getElementById('readingPaneInput')?.focus();
  },

  _renderReadingPaneAttachments() {
    const tray = document.getElementById('readingPaneAttachments');
    if (!tray) return;
    const list = this._readingPaneAttachments || [];
    tray.hidden = !list.length;
    tray.replaceChildren(
      ...list.map((path, index) => {
        const chip = document.createElement('span');
        chip.className = 'rp-attachment';
        chip.title = path;
        const name = document.createElement('span');
        name.className = 'rp-attachment-name';
        name.textContent = this._readingPaneAttachmentNames?.get(path) || path.split('/').pop();
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'rp-attachment-remove';
        remove.setAttribute('aria-label', 'Remove attachment');
        remove.textContent = '×';
        remove.addEventListener('click', () => {
          this._readingPaneAttachments.splice(index, 1);
          this._renderReadingPaneAttachments();
          this._growReadingPaneInput?.();
        });
        chip.append(name, remove);
        return chip;
      })
    );
  },

  /** Dictation for the active session lands in the composer while the view shows. */
  insertReadingPaneText(sessionId, text) {
    const input = document.getElementById('readingPaneInput');
    if (!input || sessionId !== this.activeSessionId || !this._readingPaneVisible()) return false;
    const gap = input.value && !/\s$/.test(input.value) ? ' ' : '';
    input.value += gap + text;
    input.dispatchEvent(new Event('input'));
    input.focus();
    return true;
  },

  async sendReadingPanePrompt() {
    const input = document.getElementById('readingPaneInput');
    const sessionId = this.activeSessionId;
    const typed = (input?.value || '').replace(/\r\n?/g, '\n').trim();
    const attached = this._readingPaneAttachments || [];
    const text = [attached.join(' '), typed].filter(Boolean).join(' ');
    if (!input || !sessionId || !text) return;
    this._readingPaneAttachments = [];
    this._renderReadingPaneAttachments();
    input.value = '';
    input.dispatchEvent(new Event('input'));
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: `${text}\r`, useMux: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) throw new Error(data?.error || `HTTP ${res.status}`);
      const session = this.sessions?.get(sessionId);
      if (session) session.status = 'busy';
      this._scheduleReadingPaneLoad(1200);
      this._scheduleReadingPaneChrome(0);
    } catch (err) {
      input.value = typed;
      this._readingPaneAttachments = attached;
      this._renderReadingPaneAttachments();
      input.dispatchEvent(new Event('input'));
      this.showToast?.(`Could not send: ${err.message || err}`, 'error');
    }
  },

  // ── Wiring ──────────────────────────────────────────────────────────────

  /** Active session changed (selectSession). */
  onReadingPaneActiveSession() {
    this._readingPaneSignature = '';
    this._readingPaneFooterKey = null;
    this._readingPaneLiveOpen = false;
    this._readingPaneLiveAuto = false;
    this._readingPaneAttachments = [];
    this._renderReadingPaneAttachments();
    this.refreshReadingPane();
    this.onReadingPaneHooks(this.activeSessionId);
  },

  /** Turn ends and transcript events for any session: only the active one is re-read. */
  onReadingPaneSessionEvent(sessionId) {
    if (!sessionId || sessionId !== this.activeSessionId) return;
    this._scheduleReadingPaneLoad();
    this._scheduleReadingPaneChrome();
  },

  _onReadingPaneTranscriptEvent(data) {
    this.onReadingPaneSessionEvent(data?.sessionId);
  },

  initReadingPane() {
    if (this._readingPaneInit) return;
    this._readingPaneInit = true;
    this._initReadingPaneComposer();
    // The skin is set on <html data-skin> by applySkin() (settings-ui.js) and by the
    // pre-paint script; following the attribute covers both without touching either.
    new MutationObserver(() => this.refreshReadingPane()).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-skin'],
    });
    this.refreshReadingPane();
  },
});
