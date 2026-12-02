/**
 * @fileoverview Reading pane: the active session's conversation drawn the way the
 * ChatGPT and Claude web apps draw it, docked beside the terminal.
 *
 * A terminal is a grid of fixed-width cells, so a proportional face (ChatGPT's
 * system sans, Claude's serif) can never look like the site inside it: every
 * letter gets a cell as wide as a "W". This pane is the answer: the agent's
 * answers and the user's prompts, read from the CLI's own transcript through
 * `GET /api/sessions/:id/last-response?context=full` (the Response Viewer's
 * reader, so nothing new on the server), rendered as HTML with the site's type,
 * column and bubbles. The terminal stays where it was, for everything else.
 *
 * Where it shows: only under the product-inspired skins (`chatgpt-like-*`,
 * `claude-like-*`, see `_readingPaneSkin()`), on a viewport at least
 * `READING_PANE_MIN_VIEWPORT` wide, for a session whose CLI keeps a transcript
 * (never a shell). The header button and the pane's own close button hide it on
 * this device (`codeman:readingPaneHidden`, localStorage); its width is the
 * drag handle's (`codeman:readingPaneWidth`). Both are per-device on purpose and
 * never reach `settings.json`.
 *
 * When it reads: on show, on a session switch, on the active session's
 * `transcript:tool_start`/`tool_end`/`complete`, `session:idle` and `hook:stop`
 * (debounced), and every `READING_PANE_POLL_MS` while that session is busy, so
 * a long answer without tool calls still fills in. Nothing at all while hidden.
 * A read that returns what is already drawn changes nothing on screen.
 *
 * The composer sends through `POST /api/sessions/:id/input` with `useMux: true`
 * (one bracketed paste plus Enter, multi-line kept), the route every other
 * typed prompt takes, so it is user input (`fromUser`) like the terminal's.
 *
 * Model output is rendered only through `_renderMarkdown` (marked + DOMPurify)
 * via `_buildResponseViewerMessage`; prompts and labels go in as textContent.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency app.js (activeSessionId, sessions, _buildResponseViewerMessage, _bindResponseViewerInteractions, showToast)
 * @loadorder after app.js
 */

const READING_PANE_SKINS = {
  'chatgpt-like-light': 'chatgpt',
  'chatgpt-like-dark': 'chatgpt',
  'claude-like-light': 'claude',
  'claude-like-dark': 'claude',
};
const READING_PANE_MIN_VIEWPORT = 900;
const READING_PANE_POLL_MS = 4000;
const READING_PANE_DEBOUNCE_MS = 400;
const READING_PANE_MAX_MESSAGES = 120;
const READING_PANE_HIDDEN_KEY = 'codeman:readingPaneHidden';
const READING_PANE_WIDTH_KEY = 'codeman:readingPaneWidth';
const READING_PANE_MIN_WIDTH = 340;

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

  /** Whether the pane CAN show for the active session (skin, width, CLI), ignoring the user's hide. */
  _readingPaneEligible() {
    if (!this._readingPaneSkin()) return false;
    if (window.innerWidth < READING_PANE_MIN_VIEWPORT) return false;
    const session = this.sessions?.get(this.activeSessionId);
    if (!session) return false;
    return session.mode !== 'shell';
  },

  /** Show or hide the pane and its header button to match skin, viewport, session and the user's choice. */
  refreshReadingPane() {
    const pane = document.getElementById('readingPane');
    if (!pane) return;
    const site = this._readingPaneSkin();
    const button = document.querySelector('.btn-reading-pane');
    if (button) {
      button.classList.toggle('btn-reading-pane--hidden', !site);
      button.setAttribute('aria-pressed', String(!!site && !this._readingPaneHiddenByUser()));
    }
    const show = this._readingPaneEligible() && !this._readingPaneHiddenByUser();
    pane.dataset.site = site || '';
    const input = document.getElementById('readingPaneInput');
    if (input) input.placeholder = site === 'claude' ? 'Reply…' : 'Ask anything';
    if (show) this._applyReadingPaneWidth();
    if (pane.hidden === !show) {
      if (show) this._scheduleReadingPaneLoad(0);
      return;
    }
    pane.hidden = !show;
    if (show) {
      this._growReadingPaneInput?.();
      this._readingPaneSignature = '';
      this._scheduleReadingPaneLoad(0);
      this._startReadingPanePoll();
    } else {
      this._stopReadingPanePoll();
    }
  },

  toggleReadingPane() {
    const hidden = !this._readingPaneHiddenByUser();
    try {
      if (hidden) localStorage.setItem(READING_PANE_HIDDEN_KEY, '1');
      else localStorage.removeItem(READING_PANE_HIDDEN_KEY);
    } catch {
      /* private mode: the toggle still applies for this page */
    }
    if (hidden) {
      const pane = document.getElementById('readingPane');
      if (pane) pane.hidden = true;
      this._stopReadingPanePoll();
    }
    this.refreshReadingPane();
  },

  _applyReadingPaneWidth() {
    const pane = document.getElementById('readingPane');
    if (!pane) return;
    let width = 0;
    try {
      width = Number(localStorage.getItem(READING_PANE_WIDTH_KEY)) || 0;
    } catch {
      width = 0;
    }
    const main = pane.parentElement;
    const max = Math.max(READING_PANE_MIN_WIDTH, (main?.clientWidth || window.innerWidth) - 420);
    if (width) pane.style.flexBasis = `${Math.min(Math.max(width, READING_PANE_MIN_WIDTH), max)}px`;
    else pane.style.flexBasis = '';
  },

  /** The drag handle on the pane's edge: the terminal refits through its own ResizeObserver. */
  _initReadingPaneResize() {
    const handle = document.getElementById('readingPaneResize');
    const pane = document.getElementById('readingPane');
    if (!handle || !pane || handle.dataset.bound) return;
    handle.dataset.bound = '1';
    handle.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      const startX = event.clientX;
      const startWidth = pane.getBoundingClientRect().width;
      const max = Math.max(READING_PANE_MIN_WIDTH, (pane.parentElement?.clientWidth || window.innerWidth) - 420);
      pane.classList.add('reading-pane--resizing');
      const onMove = (e) => {
        const width = Math.min(Math.max(startWidth + (startX - e.clientX), READING_PANE_MIN_WIDTH), max);
        pane.style.flexBasis = `${Math.round(width)}px`;
      };
      const onUp = () => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        pane.classList.remove('reading-pane--resizing');
        try {
          localStorage.setItem(READING_PANE_WIDTH_KEY, String(Math.round(pane.getBoundingClientRect().width)));
        } catch {
          /* ignore */
        }
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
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
    const signature = `${sessionId}\u0000${messages.length}\u0000${messages.map((m) => `${m.role}:${m.text.length}:${m.text.slice(-64)}`).join('\u0001')}`;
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

  _initReadingPaneComposer() {
    const input = document.getElementById('readingPaneInput');
    const send = document.getElementById('readingPaneSend');
    if (!input || input.dataset.bound) return;
    input.dataset.bound = '1';
    const grow = () => {
      send?.toggleAttribute('disabled', !input.value.trim());
      // Measured only while laid out: a hidden pane reports scrollHeight 0.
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
    } catch (err) {
      input.value = text;
      input.dispatchEvent(new Event('input'));
      this.showToast?.(`Could not send: ${err.message || err}`, 'error');
    }
  },

  /** Active session changed (selectSession). */
  onReadingPaneActiveSession() {
    this._readingPaneSignature = '';
    this.refreshReadingPane();
  },

  /** Turn ends and transcript events for any session: only the active one is re-read. */
  onReadingPaneSessionEvent(sessionId) {
    if (sessionId && sessionId === this.activeSessionId) this._scheduleReadingPaneLoad();
  },

  _onReadingPaneTranscriptEvent(data) {
    this.onReadingPaneSessionEvent(data?.sessionId);
  },

  initReadingPane() {
    if (this._readingPaneInit) return;
    this._readingPaneInit = true;
    this._initReadingPaneResize();
    this._initReadingPaneComposer();
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => this.refreshReadingPane(), 150);
    });
    // The skin is set on <html data-skin> by applySkin() (settings-ui.js) and by the
    // pre-paint script; following the attribute covers both without touching either.
    new MutationObserver(() => this.refreshReadingPane()).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-skin'],
    });
    this.refreshReadingPane();
  },
});
