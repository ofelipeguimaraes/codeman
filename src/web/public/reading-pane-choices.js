/**
 * @fileoverview The conversation view's answer buttons: when the agent stops on a
 * question or a permission dialog ("Waiting for your answer"), its numbered options
 * show under the activity row as buttons, so a click answers it without the terminal.
 *
 * Two ways to answer, safest first:
 * - The session's pending approval (`GET /api/approvals`, kept by the server whether
 *   or not the Approvals Inbox is on): the click goes to `POST /api/approvals/:id/answer`,
 *   which re-captures the pane and refuses (409) when that option is no longer on screen.
 * - No approval (a later question of a multi-question dialog raises no new hook): the
 *   options are read off the terminal screen, read AGAIN at click time, and the digit is
 *   typed only when the same option still stands under that number.
 * An item the server marks `answerInTerminal` (DeepSeek, codex) gets no buttons: its
 * keystrokes cannot be verified, so the card keeps "Answer in the terminal".
 *
 * Labels come from the agent's screen and are set through `textContent` only.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency reading-pane.js (_renderReadingPaneChrome calls _readingPaneDialog/_renderReadingPaneChoices)
 * @dependency api-client.js (this._apiJson)
 */

/** How long a fetched approval list is trusted before it is asked again. */
const RP_CHOICES_FETCH_MS = 2500;
/** At most this many lines of the question above the options. */
const RP_CHOICES_QUESTION_LINES = 3;
/** A dialog's own key hint: what tells a numbered list in the agent's prose from a dialog. */
const RP_CHOICES_DIALOG_HINT = /(esc to cancel|enter to (select|confirm)|↑\/↓|tab\/arrow keys)/i;

/**
 * The numbered options of the dialog at the bottom of the screen, as the server's
 * `parseDialogOptions` reads them (approval-inbox.ts): consecutive from 1, 2 to 6 of
 * them, a few description lines tolerated between, the last complete block wins.
 * Returns { options, first } (the line index of option 1) or null.
 */
function rpParseDialogOptions(lines) {
  let last = null;
  let run = [];
  let first = -1;
  let gap = 0;
  const commit = () => {
    if (run.length >= 2 && run.length <= 6) last = { options: run, first };
    run = [];
    gap = 0;
  };
  lines.forEach((line, i) => {
    const m = line.match(/^\s*(?:[│|]\s*)?(?:❯\s*)?(\d)[.)]\s+(.+?)\s*(?:[│|]\s*)?$/);
    const n = m ? Number(m[1]) : NaN;
    if (m && n === run.length + 1) {
      if (n === 1) first = i;
      run.push({ n, label: m[2].trim().slice(0, 120) });
      gap = 0;
    } else if (m && n === 1) {
      commit();
      run = [{ n: 1, label: m[2].trim().slice(0, 120) }];
      first = i;
    } else if (run.length > 0 && ++gap > 3) {
      commit();
    }
  });
  commit();
  return last;
}

Object.assign(CodemanApp.prototype, {
  /**
   * The dialog on the screen right now, or null: its options and the question above
   * them. Only while there is no composer (a dialog replaces it) and the dialog's key
   * hint is on screen, so a numbered list the agent printed is never taken for one.
   */
  _readingPaneDialog(lines, composer) {
    if (composer || !Array.isArray(lines) || !lines.length) return null;
    let end = lines.length - 1;
    while (end >= 0 && !lines[end].trim()) end--;
    const tail = lines.slice(Math.max(0, end - 40), end + 1);
    if (!tail.some((line) => RP_CHOICES_DIALOG_HINT.test(line))) return null;
    const parsed = rpParseDialogOptions(tail);
    if (!parsed) return null;
    const question = [];
    for (let i = parsed.first - 1; i >= 0 && question.length < RP_CHOICES_QUESTION_LINES; i--) {
      const text = tail[i].replace(/[│|╭╮╰╯]/g, '').trim();
      if (!text) {
        if (question.length) break;
        continue;
      }
      if (READING_PANE_RULE.test(text)) break;
      question.unshift(text);
    }
    return { options: parsed.options, question: question.join(' ') };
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
    const item = waiting || dialog ? this._readingPaneApprovalFor(sessionId) : null;
    const terminalOnly = !!item?.answerInTerminal;
    // Options: the server's, parsed from its own capture, else the screen's.
    const options = terminalOnly ? null : item?.options?.length ? item.options : dialog?.options;
    if ((!waiting && !dialog) || !options?.length || this._readingPaneAgentView) {
      if (box) box.hidden = true;
      return false;
    }
    if (!box) {
      box = document.createElement('div');
      box.className = 'rp-choices';
      box.setAttribute('role', 'group');
      box.setAttribute('aria-label', 'Answer the agent');
      const question = document.createElement('p');
      question.className = 'rp-choices-question';
      const list = document.createElement('div');
      list.className = 'rp-choices-list';
      box.append(question, list);
      live.querySelector('.rp-activity')?.after(box);
    }
    box.hidden = false;
    const question = dialog?.question || item?.message || item?.toolSummary || '';
    const key = JSON.stringify([sessionId, item?.id || '', question, options]);
    if (key === this._rpChoicesKey) return true;
    this._rpChoicesKey = key;
    box.querySelector('.rp-choices-question').textContent = question;
    box.querySelector('.rp-choices-question').hidden = !question;
    box.querySelector('.rp-choices-list').replaceChildren(
      ...options.map((option) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'rp-choice' + (option.n === 1 ? ' rp-choice--first' : '');
        const n = document.createElement('span');
        n.className = 'rp-choice-n';
        n.textContent = String(option.n);
        const label = document.createElement('span');
        label.className = 'rp-choice-label';
        label.textContent = option.label;
        button.append(n, label);
        button.title = option.label;
        button.addEventListener('click', () => this.answerReadingPaneChoice(sessionId, item?.id, option));
        return button;
      })
    );
    return true;
  },

  /** Answer the dialog with one option, through the approval when there is one. */
  async answerReadingPaneChoice(sessionId, approvalId, option) {
    if (this._rpChoiceSending) return;
    this._rpChoiceSending = true;
    const box = document.querySelector('#readingPane .rp-choices');
    box?.classList.add('rp-choices--sending');
    try {
      let ok = false;
      if (approvalId) {
        ok = !!(await this._apiJson(`/api/approvals/${encodeURIComponent(approvalId)}/answer`, {
          method: 'POST',
          body: { action: 'option', option: option.n },
        }));
      } else {
        // Read the screen again: only the same option under the same number is answered.
        const lines = this._terminalScreenLines();
        const now = this._readingPaneDialog(lines, this._readTerminalChrome(lines).composer);
        const same = now?.options?.find((o) => o.n === option.n);
        if (sessionId === this.activeSessionId && same && same.label === option.label) {
          ok = !!(await this._apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/input`, {
            method: 'POST',
            body: { input: String(option.n), useMux: true },
          }));
        }
      }
      if (!ok) this.showToast?.('The question changed or was already answered. Look again.', 'warning');
      this._rpApprovalCache = null;
      this._rpChoicesKey = '';
    } finally {
      this._rpChoiceSending = false;
      box?.classList.remove('rp-choices--sending');
      setTimeout(() => this._renderReadingPaneChrome?.(), 400);
    }
  },
});
