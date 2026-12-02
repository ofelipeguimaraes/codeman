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
 * - The activity button "peeks" the terminal: the view slides up so the bottom of
 *   the LIVE terminal shows underneath, typeable and clickable (a real mini
 *   terminal, not a copy). A permission prompt or a question (`permission_prompt` /
 *   `elicitation_dialog`, via `updateTabAlertFromHooks`) peeks it by itself and
 *   closes it again once answered.
 * - "Terminal" in the view's header lifts the view away entirely; a pill brings it back.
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
      this._setReadingPanePeek(false);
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

  /** Slide the conversation up to uncover the bottom of the live terminal (or put it back). */
  toggleReadingPanePeek() {
    const pane = document.getElementById('readingPane');
    this._readingPaneAutoPeek = false;
    this._setReadingPanePeek(!pane?.classList.contains('reading-pane--peek'));
  },

  _setReadingPanePeek(on) {
    const pane = document.getElementById('readingPane');
    if (!pane) return;
    pane.classList.toggle('reading-pane--peek', !!on);
    document.getElementById('readingPanePeekBtn')?.setAttribute('aria-expanded', String(!!on));
    // The terminal under it is the real one: put the caret there so a dialog's
    // arrow keys and digits go straight to the agent.
    if (on) requestAnimationFrame(() => this.terminal?.focus?.());
  },

  /** A dialog the agent is waiting on opens the mini terminal; it closes again once answered. */
  onReadingPaneHooks(sessionId) {
    if (sessionId !== this.activeSessionId || !this._readingPaneVisible()) return;
    const waiting = this._readingPaneWaiting();
    const peeking = document.getElementById('readingPane')?.classList.contains('reading-pane--peek');
    if (waiting && !peeking) {
      this._readingPaneAutoPeek = true;
      this._setReadingPanePeek(true);
    } else if (!waiting && peeking && this._readingPaneAutoPeek) {
      this._readingPaneAutoPeek = false;
      this._setReadingPanePeek(false);
    }
    this._scheduleReadingPaneChrome(0);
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
      this._renderReadingPane(sessionId, messages);
    } catch (err) {
      console.warn('[ReadingPane] read failed:', err);
    } finally {
      this._readingPaneLoading = false;
    }
  },

  _renderReadingPane(sessionId, messages) {
    const body = document.getElementById('readingPaneBody');
    if (!body) return;
    const signature = `${sessionId}\u0000${messages.length}\u0000${messages
      .map((m) => `${m.role}:${m.text.length}:${m.text.slice(-64)}`)
      .join('\u0001')}`;
    if (signature === this._readingPaneSignature) return;
    const sameSession = this._readingPaneSessionId === sessionId;
    const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 80;
    this._readingPaneSignature = signature;
    this._readingPaneSessionId = sessionId;

    const column = document.createElement('div');
    column.className = 'reading-pane-column';
    if (!messages.length) {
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
    body.replaceChildren(column);
    this._bindResponseViewerInteractions(body);
    if (!sameSession || nearBottom) body.scrollTop = body.scrollHeight;
  },

  /** A prompt as the sites draw it: a plain-text bubble, never markdown. */
  _buildReadingPaneUserMessage(text) {
    const row = document.createElement('div');
    row.className = 'rv-message rv-msg-user reading-pane-user';
    const bubble = document.createElement('div');
    bubble.className = 'reading-pane-bubble';
    bubble.dir = 'auto';
    bubble.textContent = text;
    row.appendChild(bubble);
    return row;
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
    if (last < 0) return { working: '', footer: [] };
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
    return { working, footer: footer.map((l) => l.trim()).slice(0, 4) };
  },

  _terminalScreenLines() {
    const term = this.terminal;
    const buf = term?.buffer?.active;
    if (!buf) return [];
    const top = buf.baseY ?? 0;
    const lines = [];
    for (let y = 0; y < (term.rows || 0); y++) {
      lines.push(buf.getLine(top + y)?.translateToString(true) ?? '');
    }
    return lines;
  },

  _renderReadingPaneChrome() {
    const footerEl = document.getElementById('readingPaneFooter');
    const activity = document.getElementById('readingPanePeekBtn');
    if (!footerEl || !activity) return;
    const session = this.sessions?.get(this.activeSessionId);
    const { working, footer } = this._readTerminalChrome(this._terminalScreenLines());
    const label = activity.querySelector('.rp-activity-text');
    if (this._readingPaneWaiting()) {
      activity.dataset.state = 'waiting';
      label.textContent = 'Waiting for your answer: open the terminal';
    } else if (working || session?.status === 'busy') {
      activity.dataset.state = 'working';
      label.textContent = working || 'Thinking…';
    } else {
      activity.dataset.state = 'idle';
      label.textContent = 'Terminal';
    }
    const key = footer.join('\n');
    if (key === this._readingPaneFooterKey) return;
    this._readingPaneFooterKey = key;
    footerEl.replaceChildren(
      ...footer.map((line) => {
        const row = document.createElement('div');
        row.className = 'rp-footer-line';
        if (/bypass permissions|dangerously|yolo/i.test(line)) row.classList.add('rp-footer-line--danger');
        else if (/accept edits|auto-accept|plan mode/i.test(line)) row.classList.add('rp-footer-line--mode');
        row.textContent = line;
        return row;
      })
    );
  },

  // ── Composer ────────────────────────────────────────────────────────────

  _initReadingPaneComposer() {
    const input = document.getElementById('readingPaneInput');
    const send = document.getElementById('readingPaneSend');
    if (!input || input.dataset.bound) return;
    input.dataset.bound = '1';
    const grow = () => {
      send?.toggleAttribute('disabled', !input.value.trim());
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
    grow();
  },

  async sendReadingPanePrompt() {
    const input = document.getElementById('readingPaneInput');
    const sessionId = this.activeSessionId;
    const text = (input?.value || '').replace(/\r\n?/g, '\n').trim();
    if (!input || !sessionId || !text) return;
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
      input.value = text;
      input.dispatchEvent(new Event('input'));
      this.showToast?.(`Could not send: ${err.message || err}`, 'error');
    }
  },

  // ── Wiring ──────────────────────────────────────────────────────────────

  /** Active session changed (selectSession). */
  onReadingPaneActiveSession() {
    this._readingPaneSignature = '';
    this._readingPaneFooterKey = null;
    this._readingPaneAutoPeek = false;
    this._setReadingPanePeek(false);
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
