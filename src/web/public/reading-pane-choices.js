/**
 * @fileoverview The conversation view's answer buttons: when the agent stops on a
 * question or a permission dialog ("Waiting for your answer"), its options show under
 * the activity row as buttons, so a click answers it without the terminal.
 *
 * What the CLIs draw, measured on Claude Code 2.1.3xx and Codex 0.173 (2026-12-02):
 * - Claude: a numbered list with the cursor on `❯ N.` and the hint
 *   "Enter to select · ↑/↓ to navigate · Esc to cancel". A DIGIT selects an option,
 *   but on "Type something." it opens a text field, and from then on every digit is
 *   typed INTO that field ("4. 64"), so digits are never sent: the cursor is moved with
 *   arrow keys and the answer is Enter.
 * - Codex (request_user_input): first only a note, "? N question · ⇧← to answer", with
 *   the question and its choices printed above as `? question` and `• choice`. Shift+Left
 *   opens a panel, `› 1. Apple … 4. Other`, hint "enter submit"; arrows and Enter answer.
 * "Type something." (Claude) and "Other" (Codex) are free-text rows: the button opens a
 * text box here, and the answer moves onto the row, types the text and presses Enter.
 *
 * Every click re-reads the screen first and moves the cursor only when the same option
 * still stands there; after the arrows it reads again and presses Enter only once the
 * cursor reached it. Labels reach the DOM through `textContent` only.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency reading-pane.js (_renderReadingPaneChrome calls _readingPaneDialog/_renderReadingPaneChoices)
 * @dependency api-client.js (this._apiJson)
 */

/** How long a fetched approval list is trusted before it is asked again. */
const RP_CHOICES_FETCH_MS = 2500;
/** At most this many lines of the question above the options (a phone wraps it). */
const RP_CHOICES_QUESTION_LINES = 5;
/** Lines of description allowed between two options (a phone wraps them). */
const RP_CHOICES_MAX_GAP = 8;
/** A dialog's own key hint: what tells a numbered list in the agent's prose from a dialog. */
const RP_CHOICES_DIALOG_HINT =
  /(esc to cancel|enter to (select|confirm|save)|enter submit|enter select|esc back|↑\/↓ to navigate)/i;
/** Codex's note that a question waits behind Shift+Left. */
const RP_CHOICES_CODEX_PENDING = /⇧←\s*to answer/;
/** Rows above a dialog that are never its question. */
const RP_CHOICES_NOT_QUESTION = /^(?:[☐☒✔✻✽✢⏺●]|[▔▁─━═]{3,})/;
/** The free-text rows. */
const RP_CHOICES_FREE_TEXT = /^(type something\.?|other)$/i;

const RP_KEY_UP = '\x1b[A';
const RP_KEY_DOWN = '\x1b[B';
const RP_KEY_SHIFT_LEFT = '\x1b[1;2D';

/** agy keeps its editor above the unnumbered, searchable model picker. */
function rpParseModelPicker(lines) {
  const header = lines.findLastIndex((line) => line.trim() === 'Switch Model');
  const editorBottom = lines.findLastIndex((line) => /^─{12,}\s*$/.test(line));
  if (editorBottom < 0 || header <= editorBottom || lines.slice(editorBottom + 1, header).some((line) => line.trim())) {
    return null;
  }
  const panel = lines.slice(header + 1);
  const keyboard = panel.findIndex((line) => /^Keyboard: (?:↑\/↓ Navigate|esc Clear search)/i.test(line));
  const search = panel.findIndex((line) => /^\s{2}Search:/.test(line));
  if (search < 0 || keyboard <= search) return null;
  const options = [];
  let cursor = 0;
  for (const line of panel.slice(search + 1, keyboard)) {
    if (/^\s*(?:Effort|Planner)\b|^\s*No models match/.test(line)) break;
    const option = /^([> ]) +([\p{L}\p{N}][^─]+)$/u.exec(line.trimEnd());
    if (!option) continue;
    const n = options.length + 1;
    if (option[1] === '>') cursor = n;
    options.push({ n, label: option[2], freeText: false });
  }
  if (options.length && !cursor) return null;
  return { question: 'Switch Model', options, cursor, nativeModelPicker: true };
}

/**
 * The numbered options of the dialog at the bottom of the screen: consecutive from 1,
 * 2 to 9 of them, description lines tolerated between, the last complete block wins.
 * Returns { options: [{n, label, at}], first, cursor } (cursor: the n under ❯/›) or null.
 */
function rpParseDialogOptions(lines) {
  let last = null;
  let run = [];
  let cursor = 0;
  let gap = 0;
  const commit = () => {
    if (run.length >= 2) last = { options: run, first: run[0].at, cursor };
    run = [];
    cursor = 0;
    gap = 0;
  };
  lines.forEach((line, i) => {
    const m = line.match(/^\s*(?:[│|]\s*)?([❯›>]\s*)?(\d)[.)]\s+(.*?)\s*(?:[│|]\s*)?$/);
    const n = m ? Number(m[2]) : NaN;
    if (m && n === 1 && run.length) commit();
    if (m && n === run.length + 1) {
      run.push({ n, label: m[3].trim().slice(0, 160), at: i });
      if (m[1]) cursor = n;
      gap = 0;
    } else if (run.length > 0 && ++gap > RP_CHOICES_MAX_GAP) {
      commit();
    }
  });
  commit();
  return last;
}

/** Codex's pending question: the last `? question` with its `• choice` lines under it. */
function rpParseCodexPending(lines) {
  if (!lines.some((line) => RP_CHOICES_CODEX_PENDING.test(line))) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const q = lines[i].match(/^\?\s+(.+?)\s*$/);
    if (!q) continue;
    const options = [];
    // Codex leaves a blank row between the question and each choice.
    for (let j = i + 1, blanks = 0; j < lines.length; j++) {
      if (!lines[j].trim()) {
        if (++blanks > 1) break;
        continue;
      }
      blanks = 0;
      const b = lines[j].match(/^\s{1,4}•\s+(.+?)\s*$/);
      if (!b) break;
      options.push({ n: options.length + 1, label: b[1].slice(0, 160), freeText: false });
    }
    if (options.length >= 2) return { question: q[1], options, codexPending: true, cursor: 0 };
  }
  return null;
}

/** The same option in a fresh read: by number and label, or by number on a free-text row. */
function rpSameOption(dialog, option) {
  const now = dialog?.options?.find((o) => o.n === option.n);
  if (!now) return null;
  if (now.label === option.label) return now;
  return option.freeText && now.freeText ? now : null;
}

Object.assign(CodemanApp.prototype, {
  /**
   * The dialog on the screen right now, or null: { question, options, cursor,
   * codexPending? }. Only while there is no composer (a dialog replaces it) and a
   * dialog's key hint is on screen, so a numbered list the agent printed is never one.
   */
  _readingPaneDialog(lines, composer) {
    if (!Array.isArray(lines) || !lines.length) return null;
    let end = lines.length - 1;
    while (end >= 0 && !lines[end].trim()) end--;
    const tail = lines.slice(Math.max(0, end - 60), end + 1);
    const picker = rpParseModelPicker(tail);
    if (picker) return picker;
    if (!composer && tail.some((line) => RP_CHOICES_DIALOG_HINT.test(line))) {
      const parsed = rpParseDialogOptions(tail);
      if (parsed) {
        const question = [];
        for (let i = parsed.first - 1; i >= 0 && question.length < RP_CHOICES_QUESTION_LINES; i--) {
          const text = tail[i].replace(/[│|╭╮╰╯]/g, '').trim();
          if (!text) {
            if (question.length) break;
            continue;
          }
          // A rule (Claude's pickers draw theirs in ▔), a tab header, or the turn's
          // own rows above it ("✻ Sautéed for 2m · done", "⏺ …") end the question.
          if (READING_PANE_RULE.test(text) || RP_CHOICES_NOT_QUESTION.test(text)) break;
          question.unshift(text);
        }
        const options = parsed.options.map(({ n, label }) => ({
          n,
          label,
          freeText: RP_CHOICES_FREE_TEXT.test(label),
        }));
        // Claude's free-text row shows what was typed in it ("4. 64"); it is the row
        // right above "Chat about this".
        const lastOption = options[options.length - 1];
        if (options.length >= 3 && /^chat about this$/i.test(lastOption.label)) {
          options[options.length - 2].freeText = true;
        }
        return { question: question.join(' ').slice(0, 300), options, cursor: parsed.cursor };
      }
    }
    return rpParseCodexPending(tail);
  },

  /** The session's pending approval, from the page's store or a short-lived fetch. */
  _readingPaneApprovalFor(sessionId) {
    for (const item of this.approvals?.values() || []) {
      if (item.sessionId === sessionId) return item;
    }
    const cache = this._rpApprovalCache;
    const fresh = cache && Date.now() - cache.at < RP_CHOICES_FETCH_MS;
    if (!fresh && !this._rpApprovalFetch) {
      this._rpApprovalFetch = this._apiJson('/api/approvals')
        .then((data) => {
          this._rpApprovalCache = { at: Date.now(), items: (data && data.approvals) || [] };
        })
        .catch(() => {})
        .finally(() => {
          this._rpApprovalFetch = null;
          this._renderReadingPaneChrome?.();
        });
    }
    return (cache?.items || []).find((item) => item.sessionId === sessionId) || null;
  },

  /**
   * Draw (or hide) the answer buttons under the activity row. `dialog` is what
   * `_readingPaneDialog` read off the screen; `waiting` is the hook state.
   */
  _renderReadingPaneChoices(live, waiting, dialog) {
    let box = live.querySelector('.rp-choices');
    const sessionId = this.activeSessionId;
    const options = dialog?.options;
    if (!dialog || (!options?.length && !dialog.nativeModelPicker) || this._readingPaneAgentView) {
      if (box) box.hidden = true;
      this._rpChoicesKey = '';
      return false;
    }
    if (!box) {
      box = document.createElement('div');
      box.className = 'rp-choices';
      box.setAttribute('role', 'group');
      box.setAttribute('aria-label', this._rpT('Answer the agent'));
      const question = document.createElement('p');
      question.className = 'rp-choices-question';
      const list = document.createElement('div');
      list.className = 'rp-choices-list';
      box.append(question, list);
      live.querySelector('.rp-activity')?.after(box);
    }
    box.hidden = false;
    // While an answer is being written or sent, the box stays as it is.
    if (box.querySelector('.rp-choice-text') || this._rpChoiceSending) return true;
    const item = waiting && !dialog.nativeModelPicker ? this._readingPaneApprovalFor(sessionId) : null;
    const question = dialog.question || item?.message || '';
    const key = JSON.stringify([
      sessionId,
      question,
      !!dialog.nativeModelPicker,
      options.map((o) => [o.n, o.freeText ? '' : o.label]),
      window.CodemanI18n?.language || '',
    ]);
    if (key === this._rpChoicesKey) return true;
    this._rpChoicesKey = key;
    // The CLI's words, translated for display only: the answer re-reads the screen
    // and matches the English labels (rpSameOption), never this text.
    box.querySelector('.rp-choices-question').textContent = dialog.nativeModelPicker
      ? this._rpT('Model')
      : this._rpCliT(question);
    box.dataset.question = question;
    box.querySelector('.rp-choices-question').hidden = !question;
    // Codex's panel adds a free-text "Other" that its note does not list.
    const shown = dialog.codexPending
      ? [...options, { n: options.length + 1, label: 'Other', freeText: true }]
      : options;
    const buttons = shown.map((option) => {
      const button = document.createElement('button');
      button.type = 'button';
      const emphasized = dialog.nativeModelPicker ? /\(current\)$/i.test(option.label) : option.n === 1;
      button.className = 'rp-choice' + (emphasized ? ' rp-choice--first' : '');
      const n = document.createElement('span');
      n.className = 'rp-choice-n';
      n.textContent = String(option.n);
      const label = document.createElement('span');
      label.className = 'rp-choice-label';
      // A free-text row reads as what it is, whatever was typed in it so far. A
      // label with a column of description ("Opus 5.5   For complex work") shows
      // the description muted under the name.
      // The CLI's words are translated for display only, field by field.
      const [main, ...rest] = option.freeText ? [this._rpT('Write my own answer…')] : option.label.split(/\s{2,}/);
      label.textContent = option.freeText ? main : this._rpCliT(main);
      if (!dialog.nativeModelPicker) button.append(n);
      button.append(label);
      if (rest.length) {
        const detail = document.createElement('span');
        detail.className = 'rp-choice-detail';
        detail.textContent = rest
          .flatMap((part) => part.split(' · '))
          .map((part) => this._rpCliT(part))
          .join(' · ');
        button.append(detail);
      }
      button.title = option.freeText ? this._rpT('Write your own answer') : this._rpCliT(option.label);
      button.addEventListener('click', () =>
        option.freeText
          ? this._openReadingPaneChoiceText(button, sessionId, option)
          : this.answerReadingPaneChoice(sessionId, option)
      );
      return button;
    });
    if (dialog.nativeModelPicker) {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'rp-choice-cancel';
      cancel.textContent = this._rpT('Cancel');
      cancel.addEventListener('click', () => this.openReadingPaneModelPicker());
      buttons.push(cancel);
    }
    box.querySelector('.rp-choices-list').replaceChildren(...buttons);
    return true;
  },

  /** A free-text row: a text box in place of its button, sent with Enter or Send. */
  _openReadingPaneChoiceText(button, sessionId, option) {
    const row = document.createElement('form');
    row.className = 'rp-choice-text';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'rp-choice-input';
    input.placeholder = this._rpT('Your answer');
    input.setAttribute('aria-label', this._rpT('Your answer'));
    input.maxLength = 2000;
    const send = document.createElement('button');
    send.type = 'submit';
    send.className = 'rp-choice-send';
    send.textContent = this._rpT('Send');
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'rp-choice-cancel';
    cancel.textContent = this._rpT('Cancel');
    cancel.addEventListener('click', () => {
      this._rpChoicesKey = '';
      row.replaceWith(button);
      this._renderReadingPaneChrome?.();
    });
    row.addEventListener('submit', (event) => {
      event.preventDefault();
      const text = input.value.replace(/\s+/g, ' ').trim();
      if (!text) return input.focus();
      row.remove();
      this._rpChoicesKey = '';
      this.answerReadingPaneChoice(sessionId, option, text);
    });
    row.append(input, send, cancel);
    button.replaceWith(row);
    input.focus();
  },

  /** Keys into the pane (arrows, Enter) as a key press sends them; text goes as a paste. */
  async _readingPaneChoiceKeys(sessionId, input, useMux = false) {
    return !!(await this._apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/input`, {
      method: 'POST',
      body: { input, useMux },
    }));
  },

  /** Read the dialog again until `test` holds, for at most `ms`. */
  async _waitReadingPaneDialog(test, ms = 2500) {
    const until = Date.now() + ms;
    for (;;) {
      const lines = this._terminalScreenLines();
      const dialog = this._readingPaneDialog(lines, this._readTerminalChrome(lines).composer);
      if (test(dialog)) return dialog;
      if (Date.now() > until) return null;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  },

  /**
   * Answer the dialog with one option: (Codex) open its panel, move the cursor onto
   * the option with arrows, (free text) type the text, then press Enter. Each step
   * checks the screen first, so nothing is pressed on a dialog that changed.
   */
  async answerReadingPaneChoice(sessionId, option, text) {
    if (this._rpChoiceSending) return;
    // The CLI's own question (the shown one may be translated): the model pick reads it.
    const question = document.querySelector('#readingPane .rp-choices')?.dataset.question || '';
    const nativeModelPicker = question === 'Switch Model';
    const matches = (dialog, selected) =>
      sessionId === this.activeSessionId &&
      !!dialog?.nativeModelPicker === nativeModelPicker &&
      !!rpSameOption(dialog, selected);
    this._rpChoiceSending = true;
    const box = document.querySelector('#readingPane .rp-choices');
    box?.classList.add('rp-choices--sending');
    const fail = () =>
      this.showToast?.(this._rpT('The question changed or was already answered. Look again.'), 'warning');
    try {
      if (sessionId !== this.activeSessionId) return fail();
      let dialog = await this._waitReadingPaneDialog(
        (d) =>
          sessionId === this.activeSessionId &&
          !!d &&
          (d.codexPending && !nativeModelPicker ? option.freeText || !!rpSameOption(d, option) : matches(d, option)),
        300
      );
      if (!dialog) return fail();
      if (dialog.codexPending) {
        const label = option.label;
        await this._readingPaneChoiceKeys(sessionId, RP_KEY_SHIFT_LEFT);
        // The panel numbers the same choices and adds "Other": find this one by its label.
        dialog = await this._waitReadingPaneDialog((d) => !!d && !d.codexPending && d.cursor > 0);
        const target = option.freeText
          ? dialog?.options.find((o) => o.freeText)
          : dialog?.options.find((o) => o.label === label);
        if (!target) return fail();
        option = target;
      }
      const from = dialog.cursor || 1;
      const moves = option.n - from;
      if (moves) {
        await this._readingPaneChoiceKeys(sessionId, (moves > 0 ? RP_KEY_DOWN : RP_KEY_UP).repeat(Math.abs(moves)));
        dialog = await this._waitReadingPaneDialog((d) => d?.cursor === option.n && matches(d, option));
        if (!dialog) return fail();
      }
      if (text) {
        // Claude's text field keeps what was typed before: erase it first.
        const now = dialog.options.find((o) => o.n === option.n)?.label || '';
        const old = RP_CHOICES_FREE_TEXT.test(now) ? 0 : [...now].length;
        if (old) await this._readingPaneChoiceKeys(sessionId, '\x7f'.repeat(old + 2));
        await this._readingPaneChoiceKeys(sessionId, text, true);
        await this._waitReadingPaneDialog((d) => !d || JSON.stringify(d.options).includes(text.slice(0, 12)), 2000);
      }
      if (sessionId !== this.activeSessionId) return fail();
      await this._readingPaneChoiceKeys(sessionId, '\r');
      this._rpApprovalCache = null;
      this._noteReadingPaneModelPick?.(sessionId, question, option);
    } finally {
      this._rpChoiceSending = false;
      this._rpChoicesKey = '';
      box?.classList.remove('rp-choices--sending');
      setTimeout(() => this._renderReadingPaneChrome?.(), 400);
    }
  },
});
