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
 * - Floating switches open the full terminal and bring the conversation back.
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
  'gemini-like-light': 'gemini',
  'gemini-like-dark': 'gemini',
};
const READING_PANE_POLL_MS = 4000;
/** While the session is idle the shown conversation is still re-read this often. */
const READING_PANE_IDLE_POLL_MS = 15000;
const READING_PANE_DEBOUNCE_MS = 400;
const READING_PANE_MAX_MESSAGES = 120;
/** How long a sent prompt is drawn while the transcript has not taken it yet. */
const READING_PANE_OUTGOING_TTL_MS = 30000;
/** A row of the CLI's task list under its composer: a status glyph, then the task. */
const READING_PANE_TASK_ROW = /^[○◯●◉◎⏺◐◑◒◓]\s+\S/;
const READING_PANE_HIDDEN_KEY = 'codeman:readingPaneHidden';
/** Per-session composer draft: `codeman:readingPaneDraft:<sessionId>`. */
const READING_PANE_DRAFT_KEY = 'codeman:readingPaneDraft:';
/** Per session: the last `/clear` this device saw, and what the conversation held then. */
const READING_PANE_RESET_KEY = 'codeman:readingPaneReset:';
/** Lines of the CLI's screen the live card mirrors. */
const READING_PANE_LIVE_LINES = 120;
/** Rows of scrollback above the screen the live card may reach into. */
const READING_PANE_LIVE_SCROLLBACK = 120;
/** A prompt upload (image-input.js / paste-image route) named in a prompt's text. */
// The name ends at its own extension, so text typed right after it with no space
// ("…paste-1-ab.pngNo canto…", a dictation app pasting behind the path) stays text.
const READING_PANE_UPLOAD_PATH =
  /(?:^|\s)(\/\S*?\/\.codeman-uploads\/paste-[^\s/]*?\.(?:png|jpe?g|gif|webp|bmp|heic|heif|mp4|webm|mov|m4v|ogv|pdf|docx|pptx|xlsx|zip|txt|md|ini|csv|tsv|json|log|ya?ml|xml))(?![a-z0-9.])/g;
/** Wrapper tags a CLI writes around pasted text (Claude Code's `<pasted_content id=…>`). */
const READING_PANE_PASTE_TAG = /<\/?pasted_content\b[^>]*>/g;
/** A horizontal rule in a CLI's chrome: a long run of box-drawing dashes. */
/** First row of a composer band: the CLI's prompt glyph (Claude ❯, others > or ›). */
const READING_PANE_COMPOSER_GLYPH = /^\s{0,2}[❯>›]/;
const READING_PANE_RULE = /[─━═]{12,}/;
/** A working line: a spinner glyph, a verb and an ellipsis, or an interrupt hint. */
const READING_PANE_WORKING =
  /^[✻✽✶✳✢✺✹·*⏺◐◓◑◒⠀-⣿•]\s*(?:\S.*(?:…|\.\.\.)|(?:Working|Thinking)\b)|(esc|ctrl\+c) to interrupt|^(?:[•·] )?[A-Za-z].*\(\d[0-9hms ]{0,30}[^)]{0,40}…$/i;

Object.assign(CodemanApp.prototype, {
  // ── Copy ────────────────────────────────────────────────────────────────

  /**
   * Application copy for the view's surfaces the page translator skips (they hold the
   * agent's own text: the conversation, the activity row, the subagent cards), so the
   * copy is translated where it is written. `{name}` slots are filled from `vars`.
   */
  _rpT(source, vars = {}) {
    if (typeof window.codemanT === 'function') return window.codemanT(source, vars);
    return String(source).replace(/\{([a-zA-Z]\w*)\}/g, (match, key) => (key in vars ? String(vars[key]) : match));
  },

  /** A line the CLI drew (a dialog's question or option), worded for display only. */
  _rpCliT(text) {
    return window.CodemanI18n?.cliText ? window.CodemanI18n.cliText(text) : text;
  },

  /** Translate UI activity without changing the terminal's text, timings or token counts. */
  _rpWorkingT(text) {
    if (!text) return this._rpT('Working…');
    if ((window.CodemanI18n?.language || 'en') === 'en') return text;
    const icon = text.match(/^[✻✽✶✳✢✺✹·*⏺◐◓◑◒⠀-⣿•]\s*/)?.[0] || '';
    const action = text.slice(icon.length);
    const start = action.indexOf('(');
    const details = start < 0 ? '' : ` ${action.slice(start)}`;
    const key = /^(Thinking|Cogitating|Pondering|Reasoning|Mulling|Contemplating)\b/i.test(action)
      ? 'Thinking…'
      : 'Working…';
    return (
      icon +
      this._rpT(key) +
      details
        .replace(/esc to (?:interrupt|cancel)/gi, () => this._rpT('Esc to interrupt'))
        .replace(/ctrl\+c to interrupt/gi, () => this._rpT('Ctrl+C to interrupt'))
        .replace(/\b(?:esc|es|e)[a-z ]{0,20}…$/gi, () => `${this._rpT('Esc to interrupt')})`)
        .replace(/…$/, '…)')
    );
  },

  /** `_readingPaneBackgroundWork()`'s English list ("2 shells, 1 monitor"), for display. */
  _rpBackgroundT(work) {
    return String(work || '')
      .split(', ')
      .map((part) => {
        const m = part.match(/^(\d+) (.+)$/);
        return m ? this._rpT(`{n} ${m[2]}`, { n: m[1] }) : part;
      })
      .join(', ');
  },

  /** The site that inspired the current skin, or '' for every other skin. */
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
    if (!this._readingPaneSkin() || this._tilesOwnTerminal?.()) return false;
    const session = this.sessions?.get(this.activeSessionId);
    if (!session) return false;
    return session.mode !== 'shell';
  },

  /** Show or hide the conversation and its view switches. */
  refreshReadingPane() {
    const pane = document.getElementById('readingPane');
    if (!pane) return;
    const site = this._readingPaneSkin();
    const chatShowing = document.body?.classList.contains('chat-view-showing');
    const eligible = !chatShowing && this._readingPaneEligible();
    const show = eligible && !this._readingPaneHiddenByUser();
    if (!show) {
      this._stopReadingPaneSpeech?.();
      this._setReadingPaneEditorExpanded?.(false);
      this._closeReadingPaneKeyboard?.();
    }
    // The conversation's composer has its own mic and attach buttons, so the bottom
    // bar drops its copies while the view is on screen (CSS: html.reading-pane-shown).
    document.documentElement.classList.toggle('reading-pane-shown', show);
    const pill = document.getElementById('readingPaneReturn');
    if (pill) pill.hidden = !(eligible && !show);
    pane.dataset.site = site || '';
    // The page translator reads this attribute (a placeholder is not the user's text).
    const placeholder = site === 'claude' ? 'Reply…' : 'Ask anything';
    for (const id of ['readingPaneInput', 'readingPaneDraftPreview']) {
      const field = document.getElementById(id);
      if (field) field.placeholder = placeholder;
    }
    for (const { conversation } of this._tileGrid?.tiles.values() || []) {
      if (conversation && conversation.input.placeholder !== placeholder) conversation.input.placeholder = placeholder;
    }
    const heading = document.getElementById('activeSessionHeading');
    const headingHost = show ? document.getElementById('readingPaneHistory') : pane.parentElement;
    if (heading && headingHost && heading.parentElement !== headingHost) headingHost.prepend(heading);
    this._hookReadingPaneTerminal();
    this._schedulePlanPanel?.();
    if (pane.hidden === !show) {
      if (show) {
        this._scheduleReadingPaneLoad(0);
        this._scheduleReadingPaneChrome(0);
      }
      this.renderReadingPaneAgents?.();
      return;
    }
    pane.hidden = !show;
    if (show) {
      this._takeTerminalDraft();
      this._growReadingPaneInput?.();
      this._readingPaneSignature = '';
      this._scheduleReadingPaneLoad(0);
      this._scheduleReadingPaneChrome(0);
      this._startReadingPanePoll();
    } else {
      this._stopReadingPanePoll();
    }
    this.renderReadingPaneAgents?.();
  },

  /** Conversation <-> full terminal for this device (floating switches). */
  toggleReadingPane() {
    const hide = !this._readingPaneHiddenByUser();
    const from = hide ? 'readingPaneTerminal' : 'readingPaneReturn';
    const to = hide ? 'readingPaneReturn' : 'readingPaneTerminal';
    const moveFocus = document.activeElement?.id === from;
    // One draft, two views: what is typed in the conversation moves onto the
    // terminal's composer (no Enter), and the terminal's comes back on return.
    if (hide) this._giveDraftToTerminal();
    try {
      if (hide) localStorage.setItem(READING_PANE_HIDDEN_KEY, '1');
      else localStorage.removeItem(READING_PANE_HIDDEN_KEY);
    } catch {
      /* private mode: the toggle still applies for this page */
    }
    this.refreshReadingPane();
    if (moveFocus) document.getElementById(to)?.focus();
    // On touch devices, focusing the terminal here opens the soft keyboard before a tap on the prompt.
    if (hide && !MobileDetection.isTouchDevice()) this.terminal?.focus?.();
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

  _initReadingPaneJump() {
    const body = document.getElementById('readingPaneBody');
    const end = document.getElementById('readingPaneEnd');
    const jump = document.getElementById('readingPaneJump');
    if (!body || !end || !jump || typeof IntersectionObserver !== 'function') return;
    let viewport = null;
    const sync = () => {
      const { scrollHeight, scrollTop, clientHeight } = body;
      const atEnd = scrollHeight - scrollTop - clientHeight <= 2;
      jump.toggleAttribute('hidden', !clientHeight || atEnd);
      // Safari can clamp scrollTop before reporting the keyboard resize. Record
      // scroll events only while the viewport still has its last measured height.
      if (clientHeight && (!viewport || viewport.height === clientHeight)) {
        viewport = { height: clientHeight, top: scrollTop, atEnd, session: this.activeSessionId };
      }
    };
    this._syncReadingPaneScroll = sync;
    jump.addEventListener('click', () => this._scrollReadingPaneToBottom());
    body.addEventListener('scroll', sync, { passive: true });
    new IntersectionObserver(sync, { root: body }).observe(end);
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => {
        const previous = viewport;
        viewport = null;
        if (
          body.clientHeight &&
          previous &&
          previous.session === this.activeSessionId &&
          previous.height !== body.clientHeight
        ) {
          body.scrollTop = previous.atEnd ? body.scrollHeight : previous.top;
        }
        sync();
      }).observe(body);
    }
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
    // Every 4 s while the session works; every 15 s while it is idle, so the view
    // never needs a manual reload (an answer written while a link was down, a turn
    // driven from another device). A read identical to what is drawn changes nothing.
    this._readingPaneLastRead = Date.now();
    this._readingPanePollTimer = setInterval(() => {
      if (!this._readingPaneVisible() || document.visibilityState === 'hidden') return;
      this._scheduleReadingPaneChrome(0);
      const session = this.sessions?.get(this.activeSessionId);
      const busy = session?.status === 'busy';
      if (busy || Date.now() - (this._readingPaneLastRead || 0) >= READING_PANE_IDLE_POLL_MS) {
        this._loadReadingPane();
      }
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
    this._readingPaneLastRead = Date.now();
    try {
      // A subagent's card was clicked: its conversation is shown instead (reading-pane-agents.js).
      if (this._readingPaneAgentView) {
        await this._loadReadingPaneAgent(sessionId, this._readingPaneAgentView);
        return;
      }
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/last-response?context=full`);
      const data = (await res.json())?.data ?? {};
      if (sessionId !== this.activeSessionId) return;
      const isAgy = this.sessions?.get(sessionId)?.mode === 'antigravity';
      let messages = (Array.isArray(data.messages) ? data.messages : []).filter(
        (msg) =>
          msg &&
          (!isAgy || (msg.kind !== 'status' && msg.kind !== 'tool')) &&
          (msg.role === 'user' || msg.role === 'assistant') &&
          typeof msg.text === 'string' &&
          msg.text.trim()
      );
      if (!messages.length && typeof data.text === 'string' && data.text.trim()) {
        messages = [{ role: 'assistant', text: data.text }];
      }
      const pending = (Array.isArray(data.pending) ? data.pending : []).filter(
        (q) => typeof q === 'string' && q.trim()
      );
      this._readingPaneRawLast = { sessionId, messages, lastSubmitAt: this.sessions?.get(sessionId)?.lastSubmitAt };
      this._renderReadingPane(sessionId, this._readingPaneAfterReset(sessionId, messages), pending);
    } catch (err) {
      console.warn('[ReadingPane] read failed:', err);
    } finally {
      this._readingPaneLoading = false;
      if (sessionId === this.activeSessionId) {
        // The first read of the shown session (drawn, or failed) is what the
        // session-switch mask waits for while this view is on screen.
        this._readingPaneLoadedFor = sessionId;
        this._maybeEndSessionSwitchMask?.();
      } else {
        // The session changed while this read was in flight, and the guard
        // above turned the new session's read away: read it now, rather than
        // leaving the previous conversation's place empty until the next poll.
        this._scheduleReadingPaneLoad(0);
      }
    }
  },

  _renderReadingPane(sessionId, messages, pending = [], { agentView = false } = {}) {
    const body = document.getElementById('readingPaneBody');
    if (!body) return;
    // Prompts sent from the composer that the transcript does not hold yet, drawn at once.
    const outgoing = agentView ? [] : this._readingPaneOutgoingFor(sessionId, messages, pending);
    if (!agentView) this._readingPaneLastRender = { sessionId, messages, pending };
    const emptyText =
      messages.length || pending.length || outgoing.length
        ? ''
        : agentView
          ? 'Nothing written yet'
          : this._readingPaneSkin() === 'claude'
            ? 'How can I help you today?'
            : 'What can I help with?';
    // A turn still running has no final answer yet: its divider appears once it ends.
    const busy = !agentView && this.sessions?.get(sessionId)?.status === 'busy';
    const resetAt =
      !agentView && this._readingPaneResetShown?.sessionId === sessionId ? this._readingPaneResetShown.at : 0;
    const signature = `${sessionId}\u0000${resetAt}\u0000${busy ? 1 : 0}\u0000${messages.length}\u0000${messages
      .map((m) => `${m.role}:${m.kind || ''}:${m.turn ?? ''}:${m.text.length}:${m.text.slice(-64)}`)
      .join(
        '\u0001'
      )}\u0000${pending.join('\u0001')}\u0000${outgoing.join('\u0001')}\u0000${emptyText}\u0000${window.CodemanI18n?.language || ''}`;
    if (signature === this._readingPaneSignature) return;
    const sameSession = this._readingPaneSessionId === sessionId;
    const scrollTop = body.scrollTop;
    const nearBottom = body.scrollHeight - scrollTop - body.clientHeight < 80;
    this._readingPaneSignature = signature;
    this._readingPaneSessionId = sessionId;

    const column = document.createElement('div');
    column.className = 'reading-pane-column';
    if (resetAt) column.appendChild(this._buildReadingPaneResetDivider(resetAt));
    if (emptyText) {
      const empty = document.createElement('div');
      empty.className = 'reading-pane-empty';
      empty.textContent = emptyText;
      column.appendChild(empty);
    } else {
      // The greeting is UI copy. Conversation text must stay as written.
      column.setAttribute('data-i18n-skip', '');
      const agentLabel = this._getResponseViewerAgentLabel?.() || this._rpT('Assistant');
      const answers = this._readingPaneAnswers(messages);
      const finals = agentView ? new Set() : this._readingPaneFinalAnswers(messages, answers, busy);
      let previous = null;
      for (const msg of messages.slice(-READING_PANE_MAX_MESSAGES)) {
        if (finals.has(msg)) column.appendChild(this._buildReadingPaneFinalDivider());
        const continuation =
          !!previous && previous.role === msg.role && typeof msg.turn === 'number' && previous.turn === msg.turn;
        if (msg.role === 'step') {
          // A subagent's step (reading-pane-agents.js): a quiet line between its messages.
          column.appendChild(this._buildReadingPaneAgentStep(msg.step));
        } else if (msg.role === 'user') {
          column.appendChild(this._buildReadingPaneUserMessage(msg.text));
        } else {
          column.appendChild(
            this._buildResponseViewerMessage(msg.text, 'assistant', agentLabel, { ...msg, continuation })
          );
        }
        const answer = answers.get(msg);
        if (answer) column.appendChild(this._buildReadingPaneAnswerActions(answer));
        previous = msg;
      }
    }
    for (const text of outgoing) column.appendChild(this._buildReadingPaneUserMessage(text));
    // Prompts Claude Code holds in its queue until the turn ends, as the terminal
    // shows them above its composer.
    for (const text of pending) column.appendChild(this._buildReadingPaneUserMessage(text, { queued: true }));
    // A subagent's conversation has its own activity row: the main one reads the MAIN terminal.
    const live = agentView ? this._readingPaneAgentLiveElement() : this._readingPaneLiveElement();
    live.setAttribute('data-i18n-skip', '');
    const end = document.getElementById('readingPaneEnd');
    body.replaceChildren(column, live, ...(end ? [end] : []));
    this._bindResponseViewerInteractions(column);
    body.scrollTop = !sameSession || nearBottom || this._readingPaneStickToBottom ? body.scrollHeight : scrollTop;
    this._readingPaneStickToBottom = false;
  },

  /**
   * The composer's prompts still on their way into the transcript. A prompt is drawn
   * the moment it is sent, as the terminal echoes it on Enter, and stays until the
   * transcript holds it: a user message beyond those it held when the prompt was sent,
   * or the same text in Claude Code's queue. One the transcript never takes (a send
   * the CLI swallowed) goes after `READING_PANE_OUTGOING_TTL_MS`.
   */
  _readingPaneOutgoingFor(sessionId, messages, pending) {
    const all = this._readingPaneOutgoing;
    const list = all?.get(sessionId);
    if (!list?.length) return [];
    const users = messages.filter((m) => m.role === 'user').length;
    const queued = new Set(pending.map((q) => q.trim()));
    const now = Date.now();
    // The n-th prompt still on its way arrived once the transcript holds n more user messages.
    let arrived = 0;
    const kept = [];
    for (const [index, item] of list.entries()) {
      if (users > item.users + index) arrived++;
      else if (!queued.has(item.text.trim()) && now - item.at < READING_PANE_OUTGOING_TTL_MS) kept.push(item);
    }
    // The arrived ones are counted in `users` now, so the rest count from there.
    for (const item of kept) item.users += arrived;
    if (kept.length) all.set(sessionId, kept);
    else all.delete(sessionId);
    return kept.map((item) => item.text);
  },

  /** Draw a prompt the composer just sent, before the transcript has it. */
  _addReadingPaneOutgoing(sessionId, text) {
    const last = this._readingPaneLastRender;
    const messages = last?.sessionId === sessionId ? last.messages : [];
    const pending = last?.sessionId === sessionId ? last.pending : [];
    if (!this._readingPaneOutgoing) this._readingPaneOutgoing = new Map();
    const list = this._readingPaneOutgoing.get(sessionId) || [];
    const item = { text, at: Date.now(), users: messages.filter((m) => m.role === 'user').length };
    list.push(item);
    this._readingPaneOutgoing.set(sessionId, list);
    if (sessionId === this.activeSessionId && !this._readingPaneAgentView) {
      this._renderReadingPane(sessionId, messages, pending);
    }
    return item;
  },

  /** A send that failed: its bubble goes, the text is back in the composer. */
  _dropReadingPaneOutgoing(sessionId, item) {
    const list = this._readingPaneOutgoing?.get(sessionId);
    if (!list) return;
    const index = list.indexOf(item);
    if (index < 0) return;
    list.splice(index, 1);
    const last = this._readingPaneLastRender;
    if (sessionId === this.activeSessionId && last?.sessionId === sessionId && !this._readingPaneAgentView) {
      this._renderReadingPane(sessionId, last.messages, last.pending);
    }
  },

  /** Put one action row after the last response fragment in each transcript turn. */
  _readingPaneAnswers(messages) {
    const turns = new Map();
    const answers = new Map();
    for (const [index, message] of messages.entries()) {
      if (message.role !== 'assistant' || (message.kind && message.kind !== 'response') || !message.text.trim())
        continue;
      const key = typeof message.turn === 'number' ? `turn:${message.turn}` : `row:${index}`;
      let answer = turns.get(key);
      if (!answer) {
        answer = { key, parts: [] };
        turns.set(key, answer);
      }
      answer.parts.push(message.text);
      answer.last = message;
    }
    for (const answer of turns.values()) answers.set(answer.last, answer);
    return answers;
  },

  /**
   * Pure: the response fragments that open a turn's final answer. A turn whose agent
   * wrote several fragments between its tool calls (its running commentary) gets a
   * divider before the last one, so the answer stands apart from the work that led
   * to it. A turn with one fragment needs none, and the newest turn gets none while
   * the session is busy and no prompt follows it, since its last fragment may not be
   * the last.
   */
  _readingPaneFinalAnswers(messages, answers, busy) {
    const finals = new Set();
    for (const [last, answer] of answers) {
      if (answer.parts.length < 2) continue;
      if (busy && !messages.slice(messages.indexOf(last) + 1).some((m) => m.role === 'user')) continue;
      finals.add(last);
    }
    return finals;
  },

  /** The line that sets a turn's final answer apart from the commentary above it. */
  // ─── /clear: the session restarted ────────────────────────────

  _readingPaneMessageSig(msg) {
    return msg ? `${msg.role}:${msg.timestamp || ''}:${msg.text.length}:${msg.text.slice(-64)}` : '';
  },

  _readingPaneResetStore(sessionId) {
    try {
      const value = JSON.parse(localStorage.getItem(`${READING_PANE_RESET_KEY}${sessionId}`) || 'null');
      return value && typeof value.at === 'number' ? value : null;
    } catch {
      return null;
    }
  },

  /**
   * The `/clear` (or `/new`, `/reset`) the server reported for `sessionId`, with what the
   * conversation held when this device learned of it. `messages` is the conversation to take
   * as that baseline when none was drawn before (a read made right after the reset).
   */
  _readingPaneReset(sessionId, messages) {
    const at = this.sessions?.get(sessionId)?.conversationResetAt || 0;
    let store = this._readingPaneResetStore(sessionId);
    if (at && (!store || at > store.at)) {
      const raw = this._readingPaneRawLast?.sessionId === sessionId ? this._readingPaneRawLast.messages : messages;
      store = { at, count: raw.length, last: this._readingPaneMessageSig(raw[raw.length - 1]) };
      try {
        localStorage.setItem(`${READING_PANE_RESET_KEY}${sessionId}`, JSON.stringify(store));
      } catch {
        // Storage blocked: the reset holds for this page load only.
      }
    }
    return store;
  },

  /**
   * The messages after the last reset. The CLI writes its new conversation only with the next
   * prompt, so until then the reader still serves the old one: messages stamped before the reset
   * go, and for a transcript without stamps the messages the conversation held at the reset.
   */
  _readingPaneAfterReset(sessionId, messages) {
    const reset = this._readingPaneReset(sessionId, messages);
    this._readingPaneResetShown = reset ? { sessionId, at: reset.at } : null;
    if (!reset) return messages;
    if (messages.some((m) => m.timestamp)) {
      const first = messages.findIndex((m) => m.timestamp && Date.parse(m.timestamp) >= reset.at);
      return first < 0 ? [] : messages.slice(first);
    }
    if (reset.count > 0 && messages.length >= reset.count) {
      if (this._readingPaneMessageSig(messages[reset.count - 1]) === reset.last) return messages.slice(reset.count);
    }
    return messages;
  },

  /** app.js `_onSessionUpdated`: a `/clear` reached the pane. Empty the conversation at once. */
  onReadingPaneConversationReset(sessionId) {
    if (sessionId !== this.activeSessionId || !this._readingPaneVisible?.()) return;
    const raw = this._readingPaneRawLast?.sessionId === sessionId ? this._readingPaneRawLast.messages : [];
    // The `/clear` itself, drawn the moment it was sent, belongs to the conversation that ended.
    this._readingPaneOutgoing?.delete(sessionId);
    this._renderReadingPane(sessionId, this._readingPaneAfterReset(sessionId, raw));
    this._scheduleReadingPaneLoad(0);
  },

  _buildReadingPaneResetDivider(at) {
    const divider = document.createElement('div');
    divider.className = 'rp-final-divider rp-reset-divider';
    divider.setAttribute('role', 'separator');
    const label = document.createElement('span');
    const lang = window.CodemanI18n?.language;
    const time = new Date(at).toLocaleTimeString(lang && lang !== 'en' ? lang : [], {
      hour: '2-digit',
      minute: '2-digit',
    });
    label.textContent = `${this._rpT('Session restarted')} · ${time}`;
    divider.setAttribute('aria-label', label.textContent);
    divider.appendChild(label);
    return divider;
  },

  _buildReadingPaneFinalDivider() {
    const divider = document.createElement('div');
    divider.className = 'rp-final-divider';
    divider.setAttribute('role', 'separator');
    const label = document.createElement('span');
    label.textContent = this._rpT('Last response');
    divider.setAttribute('aria-label', label.textContent);
    divider.appendChild(label);
    return divider;
  },

  _readingPaneActionButton(label, path) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const icon = document.createElementNS(ns, 'path');
    icon.setAttribute('d', path);
    svg.appendChild(icon);
    const button = document.createElement('button');
    button.type = 'button';
    button.title = this._rpT(label);
    button.setAttribute('aria-label', button.title);
    button.appendChild(svg);
    return button;
  },

  _readingPaneCopyButton(text, { label, success, failure }) {
    const copy = this._readingPaneActionButton(
      label,
      'M8 8h12a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1zM16 8V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h4'
    );
    copy.addEventListener('click', async () => {
      const copied = await this._copyText(text);
      this._setCopyControlState(copy, copied);
      this.showToast(this._rpT(copied ? success : failure), copied ? 'success' : 'error');
    });
    return copy;
  },

  _buildReadingPaneAnswerActions(answer) {
    const actions = document.createElement('div');
    actions.className = 'rp-answer-actions';
    actions.appendChild(
      this._readingPaneCopyButton(answer.parts.join('\n\n'), {
        label: 'Copy response',
        success: 'Response copied',
        failure: 'Could not copy the response',
      })
    );
    const read = this._buildReadAloudButton?.(answer);
    if (read) actions.appendChild(read);
    return actions;
  },

  /**
   * A prompt as the sites draw it: a plain-text bubble, never markdown. Paste
   * wrapper tags are dropped (their text kept), and the upload paths an attachment
   * put on the prompt become attachment chips (an image thumbnail inside the
   * workspace) above the bubble, opening the file preview.
   */
  _buildReadingPaneUserMessage(raw, { queued = false, sessionId = this.activeSessionId } = {}) {
    const replies = this.sessions?.get(sessionId)?.mode === 'codex' ? this._readCodexQuestionReplies(raw) : null;
    const { text, uploads } = replies
      ? { text: replies.map(({ answer }) => answer).join('\n\n'), uploads: [] }
      : this._splitReadingPanePrompt(raw);
    const row = document.createElement('div');
    row.className = 'rv-message rv-msg-user reading-pane-user';
    if (queued) row.classList.add('reading-pane-user--queued');
    if (uploads.length) {
      const files = document.createElement('div');
      files.className = 'rp-prompt-files';
      for (const path of uploads) files.appendChild(this._buildReadingPaneUploadChip(path, sessionId));
      row.appendChild(files);
    }
    if (replies || text) {
      const bubble = document.createElement('div');
      bubble.className = 'reading-pane-bubble';
      bubble.dir = 'auto';
      if (replies) {
        bubble.classList.add('reading-pane-bubble--replies');
        for (const { question, answer } of replies) {
          const pair = document.createElement('div');
          const prompt = document.createElement('div');
          prompt.className = 'rp-reply-question';
          prompt.dir = 'auto';
          prompt.textContent = question;
          const response = document.createElement('div');
          response.dir = 'auto';
          response.textContent = answer;
          pair.append(prompt, response);
          bubble.appendChild(pair);
        }
      } else {
        bubble.textContent = text;
      }
      row.appendChild(bubble);
    }
    // Codex can surface native attachments as placeholders in the transcript.
    const copyText = text
      .replace(/^<image name=\[Image #\d+\](?: path="[^"\r\n]*")?>\s*<\/image>[ \t]*$/gm, '')
      .replace(/^(?:\[Image #\d+\]|\*\[image ×\d+\]\*)[ \t]*$/gm, '')
      .trim();
    if (copyText) {
      const actions = document.createElement('div');
      actions.className = 'rp-answer-actions';
      actions.appendChild(
        this._readingPaneCopyButton(copyText, {
          label: 'Copy message',
          success: 'Message copied',
          failure: 'Could not copy the message',
        })
      );
      row.appendChild(actions);
    }
    if (queued) {
      const tag = document.createElement('div');
      tag.className = 'rp-queued-tag';
      tag.textContent = this._rpT('Queued · sent when the agent finishes');
      row.appendChild(tag);
    }
    return row;
  },

  /** Codex records answers to interactive questions as one tagged user message. */
  _readCodexQuestionReplies(raw) {
    const match = raw.trim().match(/^<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>$/);
    if (!match) return null;
    try {
      const replies = JSON.parse(match[1]);
      return Array.isArray(replies) &&
        replies.length &&
        replies.every(
          (reply) =>
            typeof reply?.question === 'string' &&
            reply.question.trim() &&
            typeof reply.answer === 'string' &&
            reply.answer.trim()
        )
        ? replies
        : null;
    } catch (_error) {
      return null;
    }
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
      .trim();
    return { text, uploads };
  },

  _buildReadingPaneUploadChip(path, sessionId = this.activeSessionId) {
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

  /** Follow the main terminal's buffer and viewport, even while the pane is covered. */
  _hookReadingPaneTerminal() {
    const term = this.terminal;
    if (!term || this._readingPaneHookedTerminal === term) return;
    this._readingPaneHookedTerminal = term;
    const refresh = () => {
      this._scheduleReadingPaneChrome();
      this._schedulePlanPanel?.();
    };
    term.onWriteParsed?.(refresh);
    term.onRender?.(refresh);
    term.onScroll?.(() => this._schedulePlanPanel?.());
    term.onResize?.(() => this._schedulePlanPanel?.());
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
   * between the two lowest horizontal rules, and its first row starts with the
   * prompt glyph. With no such band (a dialog on screen, a CLI that draws none, a
   * screen still being repainted) there is NO footer and `composer` is false: the
   * caller keeps the last good one. Guessing from the last lines put a phone's
   * half-repainted working line and tool rows under the composer as "status".
   * Pure over the screen lines, so it is tested without a terminal.
   */
  _readTerminalChrome(lines) {
    const rows = (lines || []).map((l) => String(l ?? '').replace(/\s+$/, ''));
    let last = rows.length - 1;
    while (last >= 0 && !rows[last].trim()) last--;
    if (last < 0) return { working: '', footer: [], screen: [], screenRows: [], composer: false };
    const rules = [];
    for (let y = last; y >= Math.max(0, last - 30) && rules.length < 2; y--) {
      if (READING_PANE_RULE.test(rows[y])) rules.push(y);
    }
    const composer =
      rules.length === 2 && rules[0] - rules[1] >= 2 && READING_PANE_COMPOSER_GLYPH.test(rows[rules[1] + 1] || '');
    let footer = [];
    let tasks = [];
    let aboveComposer = -1;
    if (composer) {
      const below = rows
        .slice(rules[0] + 1, last + 1)
        .filter((l) => l.trim() && !READING_PANE_RULE.test(l) && !READING_PANE_WORKING.test(l.trim()));
      // The CLI's task list ("● main", "◯ general-purpose · Waiting… · 32s") belongs to
      // the terminal and the subagent cards, not under the conversation's composer.
      tasks = below.filter((l) => READING_PANE_TASK_ROW.test(l.trim()));
      footer = below.filter((l) => !READING_PANE_TASK_ROW.test(l.trim()));
      aboveComposer = rules[1] - 1;
    }
    let working = '';
    // Codex and other CLIs draw a prompt without Claude's pair of horizontal rules.
    // It bounds the activity scan only; draft adoption still requires its own composer check.
    if (!composer) {
      const prompt = rows.findLastIndex((line) => READING_PANE_COMPOSER_GLYPH.test(line));
      aboveComposer = prompt >= 0 ? prompt - 1 : last;
    }
    for (let y = aboveComposer, seen = 0; y >= 0 && y >= aboveComposer - 12 && seen < 6; y--) {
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
    let end = composer ? rules[1] - 1 : last;
    while (end >= 0 && !rows[end].trim()) end--;
    const screen = [];
    const screenRows = [];
    for (let y = end; y >= 0 && screen.length < READING_PANE_LIVE_LINES; y--) {
      // One blank row is spacing; a run of them is an empty screen, not content.
      if (!rows[y].trim() && (!screen.length || !screen[0].trim())) continue;
      screen.unshift(rows[y]);
      screenRows.unshift(y);
    }
    return {
      working,
      footer: footer.map((l) => l.trim()).slice(0, 4),
      tasks: tasks.map((l) => l.trim()),
      screen,
      screenRows,
      composer,
    };
  },

  _terminalScreenLines() {
    const term = this.terminal;
    const buf = term?.buffer?.active;
    if (!buf) return [];
    const base = buf.baseY ?? 0;
    const from = Math.max(0, base - READING_PANE_LIVE_SCROLLBACK);
    this._readingPaneLineBase = from;
    const lines = [];
    for (let y = from; y < base + (term.rows || 0); y++) {
      lines.push(buf.getLine(y)?.translateToString(true) ?? '');
    }
    return lines;
  },

  /** xterm's colour for palette index `i`, from the terminal's own theme for the first 16. */
  _readingPanePaletteColor(i) {
    if (i < 16) {
      const theme = this.terminal?.options?.theme || {};
      const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
      const name = i < 8 ? names[i] : `bright${names[i - 8][0].toUpperCase()}${names[i - 8].slice(1)}`;
      return theme[name] || null;
    }
    if (i < 232) {
      const v = [0, 95, 135, 175, 215, 255];
      const n = i - 16;
      return `rgb(${v[Math.floor(n / 36)]},${v[Math.floor(n / 6) % 6]},${v[n % 6]})`;
    }
    const g = 8 + (i - 232) * 10;
    return `rgb(${g},${g},${g})`;
  },

  _readingPaneCellColor(cell, fg) {
    if (fg ? cell.isFgDefault() : cell.isBgDefault()) return null;
    const c = fg ? cell.getFgColor() : cell.getBgColor();
    if (fg ? cell.isFgRGB() : cell.isBgRGB()) return `#${c.toString(16).padStart(6, '0')}`;
    return this._readingPanePaletteColor(c);
  },

  /**
   * The live card's rows, coloured like the terminal: each row is rebuilt from the
   * xterm cells (foreground, background, bold, italic, dim, underline, inverse) as
   * runs of spans, text through textContent only. Without a buffer (tests) the
   * plain text is used.
   */
  _buildReadingPaneLiveRows(rowIndexes, fallback, bounds = {}) {
    const buf = this.terminal?.buffer?.active;
    const base = bounds.base ?? this._readingPaneLineBase ?? 0;
    const cell = buf?.getNullCell?.();
    return rowIndexes.map((rowIndex, n) => {
      const div = document.createElement('div');
      div.className = 'rp-live-row';
      const line = cell ? buf.getLine(base + rowIndex) : null;
      if (!line) {
        div.textContent = fallback[n] || '\u00a0';
        return div;
      }
      let run = null;
      let runKey = '';
      const start = bounds.start ?? 0;
      let width = Math.min(bounds.end ?? line.length, line.length);
      while (width > start && !(line.getCell(width - 1, cell)?.getChars() || '').trim()) width--;
      for (let x = start; x < width; x++) {
        line.getCell(x, cell);
        if (cell.getWidth() === 0) continue;
        let fg = this._readingPaneCellColor(cell, true);
        let bg = this._readingPaneCellColor(cell, false);
        if (cell.isInverse()) [fg, bg] = [bg || 'var(--rp-code-bg)', fg || 'var(--text)'];
        const decorations = [cell.isUnderline() && 'underline', cell.isStrikethrough?.() && 'line-through']
          .filter(Boolean)
          .join(' ');
        const key = `${fg}|${bg}|${cell.isBold()}|${cell.isItalic()}|${cell.isDim()}|${decorations}`;
        if (!run || key !== runKey) {
          run = document.createElement('span');
          if (fg) run.style.color = fg;
          if (bg) run.style.backgroundColor = bg;
          if (cell.isBold()) run.style.fontWeight = '700';
          if (cell.isItalic()) run.style.fontStyle = 'italic';
          if (cell.isDim()) run.style.opacity = '0.6';
          if (decorations) run.style.textDecoration = decorations;
          div.appendChild(run);
          runKey = key;
        }
        run.textContent += cell.getChars() || ' ';
      }
      if (!div.childNodes.length) div.textContent = '\u00a0';
      return div;
    });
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
    row.title = this._rpT('Show what the agent is doing');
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
    answer.textContent = this._rpT('Answer in the terminal');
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
    const lines = this._terminalScreenLines();
    const { working, footer, tasks, screen, screenRows, composer } = this._readTerminalChrome(lines);
    // A question or permission dialog on screen (reading-pane-choices.js).
    const dialog = this._readingPaneDialog?.(lines, composer) || null;
    // A reader at the end of the conversation stays there while the activity row
    // appears, grows or opens its card: the row lives at the very end, so without this
    // it slid half under the composer (seen on phones) until the next message arrived.
    const body = document.getElementById('readingPaneBody');
    const pinned = !!body && body.scrollHeight - body.scrollTop - body.clientHeight < 96;
    const waiting = this._readingPaneWaiting() || !!dialog;
    // The covered terminal can retain an earlier animation row. Session events
    // own activity; terminal chrome supplies the live wording, not a second state.
    const busy = session ? session.status === 'busy' || session.isWorking === true : !!working;
    // Work that goes on after the turn ended (a background shell, a monitor, a
    // subagent): the terminal and the conversation sit still, so the row says so.
    if (composer) this._readingPaneLastFooter = [...footer, ...tasks];
    const background =
      busy || waiting
        ? ''
        : this._readingPaneBackgroundWork(
            [...(this._readingPaneLastFooter || []), session?.watching || ''],
            this._readingPaneRunningAgents?.() || 0
          );
    const row = live.querySelector('.rp-activity');
    const label = live.querySelector('.rp-activity-text');
    if (waiting) {
      row.dataset.state = 'waiting';
      label.textContent = this._rpT('Waiting for your answer');
    } else if (busy) {
      row.dataset.state = 'working';
      label.textContent = this._rpWorkingT(working);
    } else if (background) {
      row.dataset.state = 'background';
      label.textContent = this._rpT('Working in the background… ({work})', { work: this._rpBackgroundT(background) });
    } else {
      row.dataset.state = 'idle';
    }
    // Answer buttons when the options can be read (reading-pane-choices.js); they say
    // all the card would, so a card the dialog opened by itself closes again.
    const choices = !!this._renderReadingPaneChoices?.(live, waiting, dialog);
    if (choices && this._readingPaneLiveAuto) this._readingPaneLiveOpen = false;
    // The row shows only while there is something to watch; the card only while open.
    live.hidden = !waiting && !busy && !background;
    if (live.hidden && !this._readingPaneLiveAuto) this._readingPaneLiveOpen = false;
    const open = !live.hidden && !!this._readingPaneLiveOpen;
    row.setAttribute('aria-expanded', String(open));
    const card = live.querySelector('.rp-live-card');
    card.hidden = !open;
    live.querySelector('.rp-live-answer').hidden = !waiting || choices;
    if (open) {
      const pre = live.querySelector('.rp-live-screen');
      const key = screen.join('\n');
      if (key !== this._readingPaneLiveKey || !pre.childNodes.length) {
        // Follow the output like a terminal does: stay pinned to the bottom unless
        // the user scrolled up to read.
        const pinned = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24 || !this._readingPaneLiveKey;
        this._readingPaneLiveKey = key;
        pre.replaceChildren(...this._buildReadingPaneLiveRows(screenRows, screen));
        if (pinned) pre.scrollTop = pre.scrollHeight;
      }
    } else {
      this._readingPaneLiveKey = '';
    }

    if (pinned && body.scrollHeight - body.scrollTop - body.clientHeight > 1) body.scrollTop = body.scrollHeight;
    this._renderReadingPaneModel(session, composer ? footer : []);
    // No readable composer this frame: the status shown stays as it was.
    if (!composer) return;
    const key = footer.join('\n');
    if (key === this._readingPaneFooterKey) return;
    this._readingPaneFooterKey = key;
    footerEl.replaceChildren(...footer.map((line) => this._buildReadingPaneStatusLine(line)));
    // A new status line can make the composer taller and the conversation shorter.
    if (pinned) body.scrollTop = body.scrollHeight;
  },

  /**
   * The model chip inside the reply box (in place of the CLI's status lines, which
   * the conversation no longer shows): the model the server knows the session runs
   * (`displayModel`), else the first field of the CLI's status line when it names a
   * model ("GPT-6.2-Sol high"), else "Model". Hidden only for a shell.
   */
  _renderReadingPaneModel(session, footer) {
    const chip = document.getElementById('readingPaneModel');
    if (!chip) return;
    const nativeFooter = /^(?:\? for shortcuts|esc to cancel)\s{2,}(.+)$/;
    const nativeStatus = footer?.find((line) => nativeFooter.test(line))?.match(nativeFooter)?.[1];
    const fields = nativeStatus?.split(/\s+·\s+/) || [];
    const isAgy = session?.mode === 'antigravity';
    const hasModelField = !isAgy || fields.length > 1;
    if (isAgy && /^(auto|ask|plan|yolo|manual|accept-edits)$/i.test(fields[0])) fields.shift();
    const nativeModel = hasModelField && !(isAgy && /^(low|medium|high|xhigh|max)$/i.test(fields[0])) ? fields[0] : '';
    const reportedModel = window.CodemanSessionHarness?.describeSessionHarness(
      session,
      window.__codemanCliCatalog
    )?.model;
    // The parked xterm can wrap agy's right-aligned status across two rows.
    let model =
      (isAgy && session.displayModel?.source === 'screen' && reportedModel) || nativeModel || reportedModel || '';
    if (!model && session?.mode !== 'shell') {
      const first = String(footer?.[0] || '')
        .split(/\s+·\s+|\s{2,}/)[0]
        .trim();
      if (/^[A-Za-z][\w.:@+-]*(?: [\w.+-]+){0,2}$/.test(first) && first.length <= 40 && /\d/.test(first)) model = first;
    }
    // A model just picked in the conversation shows at once: the CLI reports it a
    // moment later (Codex only when the session next goes idle). Until the reported
    // model changes, the pick wins; once it changes, the report does.
    const pick = this._rpModelPick;
    if (pick && pick.sessionId === session?.id) {
      // A pick the CLI never confirmed (a "No, go back") stops counting after 30 s.
      if ((model && model !== pick.before) || Date.now() - pick.at > 30000) this._rpModelPick = null;
      else model = pick.label;
    }
    // Until the CLI names its model (Codex does once the session goes idle), the chip
    // still opens the picker.
    if (!model && session && session.mode !== 'shell') model = this._rpT('Model');
    chip.hidden = !model;
    // A model name is the CLI's text: the span is skipped by the page translator.
    const name = chip.querySelector('.rp-model-name');
    if (name.textContent !== model) name.textContent = model;
  },

  /**
   * Remember a model chosen from the CLI's model picker (a question naming "model"),
   * for the chip: "Default (recommended)" stands for the model its description names.
   */
  _noteReadingPaneModelPick(sessionId, question, option) {
    if (!/\bmodel\b/i.test(question || '') || !option?.label) return;
    // Claude asks to confirm a switch that drops the cache: "Yes" keeps the pick,
    // "No, go back" drops it.
    if (/^yes\b/i.test(option.label)) return;
    if (/^no\b/i.test(option.label)) {
      this._rpModelPick = null;
      this._renderReadingPaneModel(this.sessions?.get(sessionId), []);
      return;
    }
    const [main, ...rest] = option.label.split(/\s{2,}/);
    let label = main
      .replace(/\s*\((?:current|recommended)\)\s*/gi, ' ')
      .replace(/[✔✓]/g, '')
      .trim();
    if (/^default$/i.test(label) && rest.length) label = rest[0].split(' · ')[0].trim();
    if (!label || label.length > 40) return;
    const session = this.sessions?.get(sessionId);
    const before =
      window.CodemanSessionHarness?.describeSessionHarness(session, window.__codemanCliCatalog)?.model || '';
    this._rpModelPick = { sessionId, label, before, at: Date.now() };
    this._renderReadingPaneModel(session, []);
  },

  /**
   * Open the CLI's own model picker (`/model`). Claude and Codex both draw it as a
   * numbered dialog, which the answer buttons then show (reading-pane-choices.js),
   * so the list is always the CLI's, never one kept here. Only on an idle composer:
   * typed during a turn it would queue, or land in a dialog.
   */
  async openReadingPaneModelPicker() {
    const sessionId = this.activeSessionId;
    if (!sessionId) return;
    const lines = this._terminalScreenLines();
    const { composer, working } = this._readTerminalChrome(lines);
    const session = this.sessions?.get(sessionId);
    const dialog = this._readingPaneDialog?.(lines, composer);
    if (dialog?.nativeModelPicker) {
      if (!this._rpChoiceSending) await this._readingPaneChoiceKeys(sessionId, '\x1b');
      return;
    }
    // Codex draws no rules around its composer: its `›` row near the bottom is it.
    const tail = lines.filter((l) => String(l).trim()).slice(-6);
    const ready = composer || tail.some((l) => /^›\s/.test(String(l)));
    if (!ready || working || session?.status === 'busy' || dialog) {
      this.showToast?.('Wait for the agent to finish, then change the model.', 'info');
      return;
    }
    // `/model` sits on the terminal's composer until its Enter lands: never take it
    // back into the reply box as a draft meanwhile.
    this._readingPaneTookAt = Date.now() + 7000;
    const ok = await this._apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/input`, {
      method: 'POST',
      body: { input: '/model\r', useMux: true },
    });
    if (!ok) this.showToast?.('Could not open the model list.', 'warning');
  },

  /**
   * One status line of the CLI, set in the conversation's own face: the line is
   * split into its fields (runs of 2+ spaces, " · ", " | "), a parenthesised key
   * hint is kept but muted, and the permission mode is tinted. Nothing is dropped.
   */
  /**
   * What still runs after the turn ended, from the CLI's status lines ("2 shells,
   * 1 monitor", "waiting on 1 shell", "1 background task") plus the running
   * subagents Codeman tracks. '' when nothing does. Pure but for its inputs.
   */
  _readingPaneBackgroundWork(footer, runningAgents = 0) {
    const text = (Array.isArray(footer) ? footer : []).join('  ');
    const counts = new Map();
    const pattern =
      /\b(\d+)\s+(shells?|monitors?|background terminals?|background tasks?|background jobs?|bash(?:es)?|local agents?|agents?|workflows?)\b/gi;
    for (const match of text.matchAll(pattern)) {
      const n = Number(match[1]);
      if (!n) continue;
      let noun = match[2]
        .toLowerCase()
        .replace(/^bash(es)?$/, 'shell')
        .replace(/^background terminals?$/, 'shell')
        .replace(/^local agents?$/, 'agent');
      noun = noun.replace(/(es|s)$/, '').replace(/^bash$/, 'shell');
      counts.set(noun, Math.max(counts.get(noun) || 0, n));
    }
    if (runningAgents > (counts.get('agent') || 0)) counts.set('agent', runningAgents);
    return [...counts].map(([noun, n]) => `${n} ${noun}${n === 1 ? '' : 's'}`).join(', ');
  },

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
    const editor = document.getElementById('readingPaneEditor');
    const toggle = document.getElementById('readingPaneEditorToggle');
    if (!input || !editor || !toggle || input.dataset.bound) return;
    input.dataset.bound = '1';
    const viewport = window.visualViewport;
    const phone = window.matchMedia('(max-width: 599px)');
    const preview = document.getElementById('readingPaneDraftPreview');
    const menu = document.getElementById('readingPaneEditorMenu');
    const useEditorMenu = preview && menu && MobileDetection.isHandheldDevice();
    const visibleInput = () => (input.hidden ? preview : input);
    const setMenuOpen = (open) => {
      if (!menu) return;
      menu.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
    };
    const updateEditorButton = (expanded) => {
      const opensMenu = !!useEditorMenu && !expanded;
      toggle.toggleAttribute('data-keyboard-menu', opensMenu);
      toggle.setAttribute('aria-controls', opensMenu ? menu.id : input.id);
      toggle.setAttribute('aria-expanded', String(expanded));
      const label = expanded ? 'Collapse editor' : opensMenu ? 'Editor options' : 'Expand editor';
      toggle.setAttribute('aria-label', label);
      toggle.title = label;
    };
    const model = document.getElementById('readingPaneModel');
    if (model) {
      const actions = model.parentElement;
      const floating = editor.parentElement.querySelector('.reading-pane-floating');
      const placeModel = () => {
        if (phone.matches) floating.prepend(model);
        else actions.insertBefore(model, document.getElementById('readingPaneMic'));
      };
      placeModel();
      phone.addEventListener('change', placeModel);
      model.addEventListener('click', () => this.openReadingPaneModelPicker());
    }
    const grow = (event) => {
      send?.toggleAttribute('disabled', !input.value.trim() && !this._readingPaneAttachments?.length);
      const field = visibleInput();
      if (field === preview && field.value !== input.value) field.value = input.value;
      if (!field.offsetParent || editor.matches(':modal')) return;
      const lineHeight = parseFloat(getComputedStyle(field).lineHeight);
      const viewportHeight = viewport?.height || window.innerHeight;
      const editorHeight = editor.offsetHeight;
      const controlsHeight = editorHeight - field.offsetHeight;
      // Phones share one row between the text and controls. Larger screens
      // reserve up to a quarter of the viewport for the stacked editor.
      const minLines = phone.matches ? 1 : field.rows;
      const maxLines = phone.matches ? 2 : Math.floor((viewportHeight / 4 - controlsHeight) / lineHeight);
      const scrollTop = field.scrollTop;
      const followEnd =
        field.selectionStart === field.value.length &&
        (event?.type === 'input' || scrollTop + field.clientHeight >= field.scrollHeight - 1);
      // Measure wrapping without briefly shrinking the composer and clamping
      // the scroll position of the adjacent transcript.
      editor.style.minHeight = `${editorHeight}px`;
      field.style.height = '0px';
      const textLines = field.value ? Math.round(field.scrollHeight / lineHeight) : 1;
      field.style.height = `${Math.max(minLines, Math.min(maxLines, textLines)) * lineHeight}px`;
      editor.style.removeProperty('min-height');
      field.scrollTop = followEnd ? field.scrollHeight : scrollTop;
    };
    if (useEditorMenu) {
      this._closeReadingPaneKeyboard = ({ keepMenu = false } = {}) => {
        if (!keepMenu && !menu.hidden) setMenuOpen(false);
        if (input.hidden || editor.matches(':modal')) return;
        preview.style.height = input.style.height;
        input.hidden = true;
        preview.hidden = false;
        grow();
      };
      const edit = (expanded) => {
        setMenuOpen(false);
        const fromPreview = input.hidden;
        const { selectionStart, selectionEnd, selectionDirection, scrollTop } = preview;
        const hadSelection = document.activeElement === preview || selectionStart !== selectionEnd;
        if (fromPreview) input.style.height = preview.style.height;
        input.hidden = false;
        preview.hidden = true;
        // Keep native activation inside the button's gesture. The editable field
        // has never suppressed the OS keyboard and remains open for direct taps.
        if (expanded) this._setReadingPaneEditorExpanded(true, true);
        else input.focus({ preventScroll: true });
        grow();
        if (!fromPreview) return;
        if (hadSelection) {
          input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
          input.scrollTop = scrollTop;
        } else {
          input.setSelectionRange(input.value.length, input.value.length);
          input.scrollTop = input.scrollHeight;
        }
      };
      document.getElementById('readingPaneKeyboard')?.addEventListener('click', () => edit(false));
      document.getElementById('readingPaneExpand')?.addEventListener('click', () => edit(true));
      menu.addEventListener('mousedown', (event) => {
        if (document.activeElement === visibleInput()) event.preventDefault();
      });
      document.addEventListener('pointerdown', (event) => {
        if (!menu.hidden && !menu.contains(event.target) && !toggle.contains(event.target)) setMenuOpen(false);
      });
      editor.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape' || menu.hidden) return;
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        toggle.focus({ preventScroll: true });
      });
      this._closeReadingPaneKeyboard();
      updateEditorButton(false);
    }
    const resize = () => window.requestAnimationFrame(() => grow());
    window.addEventListener('resize', resize);
    viewport?.addEventListener('resize', resize);
    let inputWidth = 0;
    const wrapping = new ResizeObserver((entries) => {
      const width = entries.find((entry) => entry.target === visibleInput())?.contentRect.width;
      if (!width || width === inputWidth) return;
      inputWidth = width;
      // Dictation expands the mic and changes the phone's wrapping width.
      if (phone.matches) resize();
    });
    wrapping.observe(input);
    if (preview) wrapping.observe(preview);
    this._growReadingPaneInput = grow;
    input.addEventListener('input', grow);

    const positionEditor = () => editor.style.setProperty('--rp-editor-top', `${viewport?.offsetTop || 0}px`);
    this._setReadingPaneEditorExpanded = (expanded, focus = false) => {
      if (expanded === editor.matches(':modal')) return;
      const { selectionStart, selectionEnd, selectionDirection, scrollTop } = input;
      if (expanded) {
        positionEditor();
        viewport?.addEventListener('resize', positionEditor);
        viewport?.addEventListener('scroll', positionEditor);
        editor.open = false;
        editor.showModal();
      } else {
        viewport?.removeEventListener('resize', positionEditor);
        viewport?.removeEventListener('scroll', positionEditor);
        editor.close();
        editor.open = true;
        grow();
      }
      updateEditorButton(expanded);
      if (focus) {
        input.focus({ preventScroll: true });
        input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
      }
      input.scrollTop = selectionStart === input.value.length ? input.scrollHeight : scrollTop;
    };
    toggle.addEventListener('mousedown', (event) => {
      if (document.activeElement === input) event.preventDefault();
    });
    toggle.addEventListener('click', () => {
      if (useEditorMenu && !editor.matches(':modal')) setMenuOpen(menu.hidden);
      else this._setReadingPaneEditorExpanded(!editor.matches(':modal'), true);
    });
    editor.addEventListener('cancel', (event) => {
      event.preventDefault();
      this._setReadingPaneEditorExpanded(false, true);
    });
    // `/` and `@` list what the CLI offers (reading-pane-complete.js); its keys come first.
    this._initReadingPaneComplete?.(input);
    // What is typed survives a reload or a tab switch, as the terminal's composer does.
    input.addEventListener('input', () => this._saveReadingPaneDraft(this.activeSessionId));
    input.addEventListener('keydown', (event) => {
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.isComposing &&
        !phone.matches &&
        !editor.matches(':modal')
      ) {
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
      if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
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
    this._saveReadingPaneDraft(sessionId);
    // Uploads return in selection order; when none failed, the picked names label them.
    if (paths.length === files.length) {
      this._readingPaneAttachmentNames ||= new Map();
      paths.forEach((path, i) => this._readingPaneAttachmentNames.set(path, files[i].name || ''));
    }
    this._renderReadingPaneAttachments();
    this._growReadingPaneInput?.();
    document.getElementById('readingPaneInput')?.focus({ preventScroll: true });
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
          this._saveReadingPaneDraft(this.activeSessionId);
          this._renderReadingPaneAttachments();
          this._growReadingPaneInput?.();
        });
        chip.append(name, remove);
        return chip;
      })
    );
  },

  /**
   * The rows of the CLI's composer: between the two lowest rules of the screen.
   * Pure over plain lines, so the test runs it; empty when there is no composer.
   */
  _readingPaneComposerRows(lines) {
    const rows = (lines || []).map((l) => String(l ?? ''));
    let last = rows.length - 1;
    while (last >= 0 && !rows[last].trim()) last--;
    const rules = [];
    for (let y = last; y >= Math.max(0, last - 30) && rules.length < 2; y--) {
      if (READING_PANE_RULE.test(rows[y])) rules.push(y);
    }
    if (rules.length < 2) return [];
    // A composer starts with its prompt glyph. Anything else between two rules (the
    // tail of a question dialog, measured: "5. Chat about this / Enter to select") is
    // not text the user typed, and nothing may be taken from it or erased in it.
    if (!READING_PANE_COMPOSER_GLYPH.test(rows[rules[1] + 1] || '')) return [];
    if (this._readingPaneDialog?.(rows, false)) return [];
    const out = [];
    for (let y = rules[1] + 1; y < rules[0]; y++) out.push(y);
    return out;
  },

  /**
   * What is typed on the terminal's composer and not yet sent, read off the xterm
   * cells. Claude Code draws its prompt suggestion faint (SGR 2) with its first letter
   * in the inverse cursor cell; both are skipped, so an empty composer reads as ''.
   * Null when the composer cannot be read or holds a paste placeholder, which only
   * the CLI can expand: that draft stays where it is.
   */
  _readTerminalComposerText() {
    const lines = this._terminalScreenLines();
    const rowIndexes = this._readingPaneComposerRows(lines);
    const buf = this.terminal?.buffer?.active;
    const cell = buf?.getNullCell?.();
    if (!rowIndexes.length || !cell) return null;
    const base = this._readingPaneLineBase || 0;
    const out = [];
    rowIndexes.forEach((rowIndex, n) => {
      const line = buf.getLine(base + rowIndex);
      if (!line) return;
      let text = '';
      for (let x = 0; x < line.length; x++) {
        line.getCell(x, cell);
        if (cell.getWidth() === 0 || cell.isDim()) continue;
        if (cell.isInverse()) {
          const next = line.getCell(x + 1, buf.getNullCell());
          if (next?.isDim()) continue;
        }
        text += cell.getChars() || ' ';
      }
      text = text.replace(/\s+$/, '');
      if (n === 0) text = text.replace(/^\s*[❯>›]\s?/, '');
      else text = text.replace(/^ {2}/, '');
      out.push(text);
    });
    const text = out.join('\n').trim();
    if (/\[Pasted text #\d+/.test(text) || /\[Image #\d+\]/.test(text)) return null;
    return text;
  },

  /** Raw bytes to the active pane (DEL, a paste without Enter); failures are dropped. */
  _readingPaneRawInput(sessionId, input, useMux = false) {
    return fetch(`/api/sessions/${encodeURIComponent(sessionId)}/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input, useMux }),
    }).catch(() => {});
  },

  /** Terminal -> conversation: adopt the composer's unsent text and empty the composer. */
  _takeTerminalDraft() {
    const sessionId = this.activeSessionId;
    const input = document.getElementById('readingPaneInput');
    if (!sessionId || !input || !this._readingPaneVisible()) return;
    // The word on the composer is a suggestion probe's (reading-pane-complete.js), not a draft.
    if (this._rpCompleteProbing) return;
    // The emptied composer takes a moment to repaint: never read it twice in a row.
    if (Date.now() - (this._readingPaneTookAt || 0) < 3000) return;
    let typed = '';
    // A phone's local-echo text has not reached the pane yet: take it from the overlay.
    const echo = this._localEchoOverlay?.pendingText || '';
    if (echo) {
      this._localEchoOverlay.clear();
      typed = echo;
    }
    const onScreen = this._readTerminalComposerText();
    if (onScreen) {
      // DEL erases one character each and never interrupts or exits, so a few
      // extra on an emptied composer do nothing. Ctrl+E first puts the caret at the end.
      const count = [...onScreen].length + 8;
      this._readingPaneTookAt = Date.now();
      this._readingPaneRawInput(sessionId, `\x05${'\x7f'.repeat(count)}`);
      typed = typed ? `${onScreen}${typed}` : onScreen;
    }
    if (!typed) return;
    input.value = input.value.trim() ? `${input.value.replace(/\s+$/, '')} ${typed}` : typed;
    this._saveReadingPaneDraft(sessionId);
    this._growReadingPaneInput?.();
  },

  /** Conversation -> terminal: the unsent draft goes onto the composer, without Enter. */
  _giveDraftToTerminal() {
    this._rpCompleteClose?.();
    // A suggestion probe still holds its word on the composer: hand the draft over after it.
    if (this._rpCompleteProbing) {
      this._rpCompleteChain?.then(() => this._giveDraftToTerminal());
      return;
    }
    const sessionId = this.activeSessionId;
    const input = document.getElementById('readingPaneInput');
    if (!sessionId || !input) return;
    const files = this._readingPaneAttachments || [];
    const text = [...files, input.value.trim()].filter(Boolean).join(' ');
    if (!text) return;
    // A paste with no carriage return is typed onto the composer and not submitted.
    this._readingPaneRawInput(sessionId, text, true);
    input.value = '';
    this._readingPaneAttachments = [];
    this._renderReadingPaneAttachments();
    this._saveReadingPaneDraft(sessionId);
  },

  /**
   * The home screen's history block under the product skins: folded into one button
   * at the foot of the screen, opened upward on a click and folded again on the next.
   * Never remembered: every visit to the home screen starts folded. Other skins draw
   * the block open, as before, and never show the button.
   */
  toggleHistoryDock(open) {
    const block = document.getElementById('historySessions');
    const button = document.getElementById('historyDockToggle');
    if (!block || !button) return;
    const next = typeof open === 'boolean' ? open : !block.classList.contains('history-dock-open');
    // The phone overview's folded past sessions follow the same rule: folded on every visit.
    if (!next) this._mobileOverviewPastOpen = false;
    block.classList.toggle('history-dock-open', next);
    button.setAttribute('aria-expanded', String(next));
    if (next) document.getElementById('searchInput')?.focus({ preventScroll: true });
  },

  /** Per-session draft (text and attached paths) in localStorage, like the composer's own. */
  _saveReadingPaneDraft(sessionId) {
    if (!sessionId) return;
    const input = document.getElementById('readingPaneInput');
    const text = input?.value || '';
    const files = this._readingPaneAttachments || [];
    try {
      const key = `${READING_PANE_DRAFT_KEY}${sessionId}`;
      if (!text && !files.length) localStorage.removeItem(key);
      else
        localStorage.setItem(
          key,
          JSON.stringify({ text, files, names: [...(this._readingPaneAttachmentNames || [])] })
        );
    } catch {
      /* quota or private mode: the draft lives for this page only */
    }
  },

  _restoreReadingPaneDraft(sessionId) {
    const input = document.getElementById('readingPaneInput');
    let draft = null;
    try {
      draft = JSON.parse(localStorage.getItem(`${READING_PANE_DRAFT_KEY}${sessionId}`) || 'null');
    } catch {
      draft = null;
    }
    const files = Array.isArray(draft?.files) ? draft.files.filter((f) => typeof f === 'string') : [];
    this._readingPaneAttachments = files;
    if (Array.isArray(draft?.names)) {
      this._readingPaneAttachmentNames ||= new Map();
      for (const pair of draft.names) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
          this._readingPaneAttachmentNames.set(pair[0], pair[1]);
        }
      }
    }
    if (input) {
      input.value = typeof draft?.text === 'string' ? draft.text : '';
      this._growReadingPaneInput?.();
    }
    this._renderReadingPaneAttachments();
  },

  /** Dictation for the active session lands in the composer while the view shows. */
  insertReadingPaneText(sessionId, text) {
    const input = document.getElementById('readingPaneInput');
    if (!input || sessionId !== this.activeSessionId || !this._readingPaneVisible()) return false;
    const gap = input.value && !/\s$/.test(input.value) ? ' ' : '';
    input.value += gap + text;
    input.dispatchEvent(new Event('input'));
    if (!this._closeReadingPaneKeyboard) input.focus({ preventScroll: true });
    return true;
  },

  async sendReadingPanePrompt() {
    // A suggestion probe still holds its word on the terminal composer: let it empty first.
    await this._rpCompleteSettle?.();
    const input = document.getElementById('readingPaneInput');
    const sessionId = this.activeSessionId;
    const typed = (input?.value || '').replace(/\r\n?/g, '\n').trim();
    const attached = this._readingPaneAttachments || [];
    const text = [attached.join(' '), typed].filter(Boolean).join(' ');
    // A subagent's conversation is read only (reading-pane-agents.js).
    if (!input || !sessionId || !text || this._readingPaneAgentView) return;
    if (this._readingPaneDialog?.(this._terminalScreenLines(), true)?.nativeModelPicker) {
      this.showToast?.(this._rpT('Close the model list to send your message.'), 'info');
      return;
    }
    this._setReadingPaneEditorExpanded?.(false);
    this._readingPaneAttachments = [];
    this._renderReadingPaneAttachments();
    input.value = '';
    this._saveReadingPaneDraft(sessionId);
    // Sending always brings the view back to the end of the conversation, however
    // far up it was scrolled, and keeps it there for the reads that follow.
    this._readingPaneStickToBottom = true;
    // A slash command never becomes a prompt in the transcript, so it is not drawn.
    const outgoing = text.startsWith('/') ? null : this._addReadingPaneOutgoing(sessionId, text);
    this._readingPaneStickToBottom = true;
    this._scrollReadingPaneToBottom();
    input.dispatchEvent(new Event('input'));
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: `${text}\r`, useMux: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) throw new Error(data?.error || `HTTP ${res.status}`);
      // Input accepted is not a turn-start event: the prompt may be queued, or
      // its idle event may already have arrived while this response was delayed.
      // Let session:working/session:idle own the state on every surface.
      this._scheduleReadingPaneLoad(1200);
      this._scheduleReadingPaneChrome(0);
    } catch (err) {
      if (outgoing) this._dropReadingPaneOutgoing(sessionId, outgoing);
      input.value = typed;
      this._readingPaneAttachments = attached;
      this._saveReadingPaneDraft(sessionId);
      this._renderReadingPaneAttachments();
      input.dispatchEvent(new Event('input'));
      this.showToast?.(this._rpT('Could not send: {error}', { error: err.message || err }), 'error');
    }
  },

  // ── Wiring ──────────────────────────────────────────────────────────────

  /** Active session changed (selectSession). */
  onReadingPaneActiveSession() {
    // Not read yet for this session (the session-switch mask waits on it).
    this._readingPaneLoadedFor = null;
    this._rpCompleteClose?.();
    this._setReadingPaneEditorExpanded?.(false);
    this._closeReadingPaneKeyboard?.();
    this._stopReadingPaneSpeech?.();
    this.showReadingPaneMain?.();
    this._readingPaneSignature = '';
    this._readingPaneFooterKey = null;
    this._readingPaneLiveOpen = false;
    this._readingPaneLiveAuto = false;
    this._restoreReadingPaneDraft(this.activeSessionId);
    this.refreshReadingPane();
    // The tab's terminal is replayed after the switch: read its composer once it is drawn.
    const sessionId = this.activeSessionId;
    setTimeout(() => {
      if (this.activeSessionId === sessionId) this._takeTerminalDraft();
    }, 2000);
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
    this._initReadingPaneJump();
    this._initReadAloudPlayer?.();
    // The skin is set on <html data-skin> by applySkin() (settings-ui.js) and by the
    // pre-paint script; following the attribute covers both without touching either.
    new MutationObserver(() => this.refreshReadingPane()).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-skin', 'lang'],
    });
    // The history dock folds again on Esc or a click anywhere outside it.
    document.addEventListener('pointerdown', (e) => {
      const block = document.getElementById('historySessions');
      if (block?.classList.contains('history-dock-open') && !block.contains(e.target)) this.toggleHistoryDock(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (document.getElementById('historySessions')?.classList.contains('history-dock-open'))
        this.toggleHistoryDock(false);
      else if (this._readingPaneAgentView && this._readingPaneVisible()) this.showReadingPaneMain?.();
    });
    // Coming back to the tab re-reads at once instead of waiting for the next tick.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this._scheduleReadingPaneLoad(0);
    });
    this.refreshReadingPane();
  },
});
