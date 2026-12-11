/**
 * @fileoverview The conversation view's autocomplete: typing `/` at the start of the
 * reply box, or `@` in a word, lists what the CLI itself would offer, as the terminal
 * does, and picking an entry completes it.
 *
 * The list is the CLI's own, never one kept here. The word being typed is mirrored onto
 * the CLI's composer in the terminal under the view, the suggestion popup the CLI draws
 * right above its composer is read off the screen, and the composer is emptied again.
 * Picking an entry moves the CLI's cursor onto it with arrow keys and presses Tab, the
 * key that inserts in Claude Code and Codex, then the completed word is read back from
 * the composer, so what lands in the reply box is exactly what the CLI would have written.
 *
 * What the CLIs draw, measured on Claude Code 2.1.345 and Codex (GPT-6.2) on 2026-12-11:
 * - Claude `/`: `❯ /copy   Copy the last response…` (cursor row), `  /color   Set the…`,
 *   descriptions wrapped onto rows indented under the description column.
 * - Claude `@`: `  + README.md` (files and folders), `  * claude (agent)   Catch-all…`.
 * - Codex `/`: `› /model   choose what model…`, `  /exit   exit Codex`.
 * - Codex `@`: `  Sites   Build and deploy websites   Plugin`, a `↓` scroll mark and the
 *   hint `enter/tab insert · esc close · ↑/↓ select · ←/→ filter`.
 * Only rows that were not on the screen before the word was typed count as the popup, so
 * the transcript above an empty composer is never read as suggestions.
 *
 * Safety: nothing is mirrored unless the terminal composer is EMPTY (the view adopted its
 * draft when it opened), every step is serialized, and the composer is emptied with
 * Ctrl+E and DEL only (never Esc, which interrupts a turn, nor Ctrl+C). A send waits for a
 * probe in flight, so the mirrored word can never ride along with the prompt.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency reading-pane.js (_terminalScreenLines, _readingPaneComposerRows,
 *   _readTerminalComposerText, _readingPaneRawInput, _readingPaneVisible, _rpT)
 */

/** Wait after the last keystroke before the CLI is asked. */
const RP_COMPLETE_DEBOUNCE_MS = 180;
/** How long the CLI gets to draw (or change) its popup. */
const RP_COMPLETE_DRAW_MS = 1200;
/** Popup rows read above the composer, at most. */
const RP_COMPLETE_MAX_ROWS = 16;
const RP_COMPLETE_KEY_UP = '\x1b[A';
const RP_COMPLETE_KEY_DOWN = '\x1b[B';
/** Rows of a popup that are not entries: key hints, scroll marks, status lines. */
const RP_COMPLETE_CHROME = /enter\/tab insert|esc close|↑\/↓|^\s*[↑↓]\s*$|^\s*loading\.\.\.\s*$|^\s*no matches\s*$/i;

Object.assign(CodemanApp.prototype, {
  /**
   * The word at the caret that opens a CLI popup, or null: the whole draft when it is a
   * slash command being typed (`/co`), else a word starting with `@` that ends at the caret.
   * Pure.
   */
  _rpCompleteToken(value, caret) {
    const before = String(value ?? '').slice(0, caret ?? 0);
    if (/^\/[\w:.-]*$/.test(before)) return { text: before, start: 0, sigil: '/' };
    const at = before.match(/(?:^|\s)(@[^\s@]*)$/);
    if (at) return { text: at[1], start: before.length - at[1].length, sigil: '@' };
    return null;
  },

  /**
   * The CLI's suggestion popup: the rows right above the composer's top rule in `after`
   * that `before` (the screen before the word was typed) did not hold. Entries come back
   * top to bottom with the row the CLI's cursor is on. Pure over plain lines.
   */
  _rpCompleteItems(before, after, sigil) {
    const rows = (after || []).map((l) => String(l ?? ''));
    let last = rows.length - 1;
    while (last >= 0 && !rows[last].trim()) last--;
    const rules = [];
    for (let y = last; y >= Math.max(0, last - 30) && rules.length < 2; y--) {
      if (READING_PANE_RULE.test(rows[y])) rules.push(y);
    }
    if (rules.length < 2) return { items: [], selected: 0 };
    const seen = new Set((before || []).map((l) => String(l ?? '').replace(/\s+$/, '')).filter((l) => l.trim()));
    const block = [];
    for (let y = rules[1] - 1; y >= 0 && block.length < RP_COMPLETE_MAX_ROWS; y--) {
      const row = rows[y].replace(/\s+$/, '');
      if (!row.trim() || seen.has(row)) break;
      block.unshift(row);
    }
    const items = [];
    let selected = -1;
    for (const row of block) {
      if (RP_COMPLETE_CHROME.test(row)) continue;
      const indent = row.length - row.trimStart().length;
      // A description wrapped onto the next row, indented under the description column.
      if (indent >= 12 && items.length && !/^\s*[❯›>]/.test(row)) {
        const prev = items[items.length - 1];
        prev.description = `${prev.description} ${row.trim()}`.trim();
        continue;
      }
      const match = row.match(/^\s*([❯›>])?\s*(.*)$/);
      const parts = match[2].split(/\s{2,}/);
      let label = parts[0].trim();
      let kind = '';
      const marker = label.match(/^([+*])\s+(.*)$/);
      if (marker) {
        kind = marker[1] === '+' ? 'file' : 'agent';
        label = marker[2];
      }
      if (!label) continue;
      if (sigil === '/' && !label.startsWith('/')) continue;
      if (match[1] && selected < 0) selected = items.length;
      items.push({ label, description: parts.slice(1).join(' · ').trim(), kind });
    }
    return { items, selected: Math.max(0, selected) };
  },

  /** Run `step` after every earlier one: the pane is driven one probe at a time. */
  _rpCompleteQueue(step) {
    const run = (this._rpCompleteChain || Promise.resolve()).then(step, step);
    this._rpCompleteChain = run.catch(() => {});
    return run;
  },

  async _rpCompleteWait(test, ms = RP_COMPLETE_DRAW_MS) {
    const until = Date.now() + ms;
    for (;;) {
      const value = test();
      if (value) return value;
      if (Date.now() > until) return null;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  },

  /** Empty the terminal composer: Ctrl+E to its end, then DEL, which never interrupts. */
  async _rpCompleteClear(sessionId, text) {
    await this._readingPaneRawInput(sessionId, `\x05${'\x7f'.repeat([...text].length + 8)}`);
    await this._rpCompleteWait(() => this._readTerminalComposerText() === '', 800);
  },

  /** The reply box changed: ask the CLI for suggestions after a short pause. */
  _rpCompleteOnInput() {
    clearTimeout(this._rpCompleteTimer);
    const input = document.getElementById('readingPaneInput');
    const token = input ? this._rpCompleteToken(input.value, input.selectionStart) : null;
    if (!token || this._readingPaneAgentView) {
      this._rpCompleteClose();
      return;
    }
    this._rpCompleteTimer = setTimeout(() => this._rpCompleteProbe(token.text), RP_COMPLETE_DEBOUNCE_MS);
  },

  _rpCompleteProbe(word) {
    const sessionId = this.activeSessionId;
    return this._rpCompleteQueue(async () => {
      const input = document.getElementById('readingPaneInput');
      const token = input ? this._rpCompleteToken(input.value, input.selectionStart) : null;
      // The draft moved on while this waited: a newer probe is queued (or none is needed).
      if (!token || token.text !== word || sessionId !== this.activeSessionId || !this._readingPaneVisible()) return;
      // Never touch a composer holding text of its own, or a screen without one.
      if (this._readTerminalComposerText() !== '') return;
      const before = this._terminalScreenLines();
      this._rpCompleteProbing = true;
      try {
        await this._readingPaneRawInput(sessionId, word);
        let list = null;
        let lastKey = '';
        let stableSince = 0;
        // Wait for the word on the composer, then for the popup to stop changing.
        await this._rpCompleteWait(() => {
          if (this._readTerminalComposerText() !== word) return false;
          list = this._rpCompleteItems(before, this._terminalScreenLines(), token.sigil);
          const key = list.items.map((i) => i.label).join('\n');
          if (key !== lastKey) {
            lastKey = key;
            stableSince = Date.now();
            return false;
          }
          return list.items.length > 0 && Date.now() - stableSince > 150;
        });
        await this._rpCompleteClear(sessionId, word);
        const now = input ? this._rpCompleteToken(input.value, input.selectionStart) : null;
        if (!list || !now || now.text !== word || sessionId !== this.activeSessionId) return;
        this._rpCompleteShow(word, token.sigil, list.items);
      } finally {
        this._rpCompleteProbing = false;
      }
    });
  },

  /**
   * Complete with entry `index` of the list shown for `word`: type the word again, move
   * the CLI's cursor onto the same entry, press Tab and read the completed word back.
   */
  _rpCompletePick(index) {
    const state = this._rpComplete;
    if (!state) return null;
    const { word, sigil, items } = state;
    const wanted = items[index];
    const sessionId = this.activeSessionId;
    this._rpCompleteClose();
    return this._rpCompleteQueue(async () => {
      const input = document.getElementById('readingPaneInput');
      const token = input ? this._rpCompleteToken(input.value, input.selectionStart) : null;
      if (!wanted || !token || token.text !== word || sessionId !== this.activeSessionId) return;
      if (this._readTerminalComposerText() !== '') return;
      const before = this._terminalScreenLines();
      this._rpCompleteProbing = true;
      let completed = null;
      try {
        await this._readingPaneRawInput(sessionId, word);
        const list = await this._rpCompleteWait(() => {
          if (this._readTerminalComposerText() !== word) return null;
          const read = this._rpCompleteItems(before, this._terminalScreenLines(), sigil);
          return read.items.some((i) => i.label === wanted.label) ? read : null;
        });
        if (list) {
          // The same entry, found by its label: the list may have moved since it was shown.
          const target = list.items.findIndex((i) => i.label === wanted.label);
          const delta = target - list.selected;
          const arrows = (delta > 0 ? RP_COMPLETE_KEY_DOWN : RP_COMPLETE_KEY_UP).repeat(Math.abs(delta));
          if (arrows) {
            await this._readingPaneRawInput(sessionId, arrows);
            await new Promise((resolve) => setTimeout(resolve, 120));
          }
          await this._readingPaneRawInput(sessionId, '\t');
          completed = await this._rpCompleteWait(() => {
            const text = this._readTerminalComposerText();
            return text && text !== word ? text : null;
          });
        }
        await this._rpCompleteClear(sessionId, completed || word);
      } finally {
        this._rpCompleteProbing = false;
      }
      if (!completed || !input || sessionId !== this.activeSessionId) return;
      const now = this._rpCompleteToken(input.value, input.selectionStart);
      if (!now || now.text !== word) return;
      // A slash command is its name alone: Claude draws the argument hint after it
      // (`/color [red|blue|…]`), which is not text the user typed.
      if (sigil === '/') completed = completed.match(/^\/\S+/)?.[0] || completed;
      // A folder keeps completing; anything else is a finished word.
      const insert = /[/\\]$/.test(completed) ? completed : `${completed} `;
      const after = input.value.slice(now.start + word.length);
      input.value = `${input.value.slice(0, now.start)}${insert}${after.replace(/^ /, '')}`;
      const caret = now.start + insert.length;
      input.focus({ preventScroll: true });
      input.setSelectionRange(caret, caret);
      input.dispatchEvent(new Event('input'));
    });
  },

  _rpCompleteEl() {
    let list = document.getElementById('readingPaneComplete');
    if (list) return list;
    const editor = document.getElementById('readingPaneEditor');
    if (!editor) return null;
    list = document.createElement('div');
    list.id = 'readingPaneComplete';
    list.className = 'rp-complete';
    list.setAttribute('role', 'listbox');
    list.setAttribute('data-i18n-skip', '');
    list.hidden = true;
    // Keep the caret in the reply box while an entry is clicked.
    list.addEventListener('mousedown', (event) => event.preventDefault());
    editor.prepend(list);
    return list;
  },

  _rpCompleteShow(word, sigil, items) {
    const list = this._rpCompleteEl();
    if (!list) return;
    if (!items.length) {
      this._rpCompleteClose();
      return;
    }
    this._rpComplete = { word, sigil, items, active: 0 };
    list.setAttribute('aria-label', this._rpT('Suggestions'));
    list.replaceChildren(
      ...items.map((item, i) => {
        const row = document.createElement('div');
        row.className = 'rp-complete-item';
        row.id = `readingPaneComplete-${i}`;
        row.setAttribute('role', 'option');
        if (item.kind) row.dataset.kind = item.kind;
        const label = document.createElement('span');
        label.className = 'rp-complete-label';
        label.textContent = item.label;
        row.appendChild(label);
        if (item.description) {
          const desc = document.createElement('span');
          desc.className = 'rp-complete-desc';
          desc.textContent = item.description;
          row.appendChild(desc);
        }
        row.addEventListener('click', () => this._rpCompletePick(i));
        return row;
      })
    );
    list.hidden = false;
    document.getElementById('readingPaneInput')?.setAttribute('aria-controls', list.id);
    this._rpCompleteMark(0);
  },

  _rpCompleteMark(active) {
    const state = this._rpComplete;
    const list = document.getElementById('readingPaneComplete');
    if (!state || !list) return;
    state.active = (active + state.items.length) % state.items.length;
    list.querySelectorAll('.rp-complete-item').forEach((row, i) => {
      const on = i === state.active;
      row.classList.toggle('active', on);
      row.setAttribute('aria-selected', String(on));
      if (on) row.scrollIntoView({ block: 'nearest' });
    });
    document
      .getElementById('readingPaneInput')
      ?.setAttribute('aria-activedescendant', `readingPaneComplete-${state.active}`);
  },

  _rpCompleteClose() {
    clearTimeout(this._rpCompleteTimer);
    this._rpComplete = null;
    const list = document.getElementById('readingPaneComplete');
    if (list) {
      list.hidden = true;
      list.replaceChildren();
    }
    const input = document.getElementById('readingPaneInput');
    input?.removeAttribute('aria-activedescendant');
  },

  /** Keys in the reply box while the list is open: arrows move, Enter/Tab pick, Esc closes. */
  _rpCompleteKeydown(event) {
    if (!this._rpComplete || event.isComposing) return false;
    const { active } = this._rpComplete;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      this._rpCompleteMark(active + (event.key === 'ArrowDown' ? 1 : -1));
    } else if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      this._rpCompletePick(active);
    } else if (event.key === 'Escape') {
      this._rpCompleteClose();
    } else {
      return false;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  },

  /** Wire the reply box (called once from _initReadingPaneComposer). */
  _initReadingPaneComplete(input) {
    // Capture phase on the field itself, so the list takes Enter before the send handler.
    input.addEventListener('keydown', (event) => this._rpCompleteKeydown(event), true);
    input.addEventListener('input', () => this._rpCompleteOnInput());
    input.addEventListener('click', () => this._rpCompleteOnInput());
    input.addEventListener('blur', () => setTimeout(() => this._rpCompleteClose(), 150));
  },

  /** Before a send: let a probe in flight empty the terminal composer first. */
  async _rpCompleteSettle() {
    this._rpCompleteClose();
    await this._rpCompleteChain;
  },
});
