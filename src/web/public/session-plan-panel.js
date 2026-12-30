/** @fileoverview Dock Claude Code's live plan diff beside the conversation. */

// The CLI paints the plan on a distinct background and puts this help line at
// its foot. Read the current frame only, never a plan quoted in scrollback.
const PLAN_PANEL_FOOTER = /^\s*│?\s*(?:[→↵]\s*)?to comment\s*[·•]\s*esc to close\s*$/i;
const PLAN_PANEL_BUSY_FOOTER = /^\s*│?\s*[→↵]\s*to comment\s*$/i;

function findPlanPanel(terminal) {
  const buffer = terminal?.buffer?.active;
  if (!buffer || terminal.cols < 80) return null;
  const base = buffer.baseY;
  const cell = buffer.getNullCell();
  const background = (line, column) => {
    const value = line?.getCell(column, cell);
    return value && !value.isBgDefault() ? `${value.getBgColorMode()}:${value.getBgColor()}` : null;
  };
  const firstColumn = Math.floor(terminal.cols / 2);
  for (let row = terminal.rows - 1; row >= Math.floor(terminal.rows / 2); row--) {
    const line = buffer.getLine(base + row);
    if (!line?.translateToString(true, firstColumn).toLowerCase().includes('to comment')) continue;
    for (let start = firstColumn; start < terminal.cols; ) {
      const color = background(line, start);
      let end = start + 1;
      while (end < terminal.cols && background(line, end) === color) end++;
      const border = line.getCell(start)?.getChars() === '│';
      const footer = color && line.translateToString(true, start, end);
      if (footer && (PLAN_PANEL_FOOTER.test(footer) || (border && PLAN_PANEL_BUSY_FOOTER.test(footer)))) {
        const onPanel = (y) => {
          const row = buffer.getLine(base + y);
          return background(row, start) === color || background(row, end - 1) === color;
        };
        let top = row;
        let bottom = row + 1;
        while (top > 0 && onPanel(top - 1)) top--;
        while (bottom < terminal.rows && onPanel(bottom)) bottom++;
        if (row - top >= 3) {
          // Captured tmux frames trim spaces beyond the last printed cell on
          // each line. The footer can be shorter than the rest of the panel.
          let right = end;
          for (let y = top; y < bottom; y++) {
            const panelRow = buffer.getLine(base + y);
            for (let column = terminal.cols - 1; column >= right; column--) {
              if (background(panelRow, column) !== color) continue;
              right = column + 1;
              break;
            }
          }
          if (right - start >= 24) return { base, start, end: right, top, bottom, border, footer: row };
        }
      }
      start = end;
    }
  }
  return null;
}

/** Read the plan's contents and diff marks using the terminal only as the source. */
function readPlanRows(buffer, bounds) {
  const { base, start, end, top, footer, border } = bounds;
  const cell = buffer.getNullCell();
  const surface = buffer.getLine(base + footer)?.getCell(start);
  const background = surface?.getBgColor();
  const backgroundMode = surface?.getBgColorMode();
  const rows = [];
  for (let row = top; row < footer; row++) {
    const line = buffer.getLine(base + row);
    if (!line) continue;
    const from = start + Number(border);
    const text = line.translateToString(true, from, end).trim();
    if (text === '×' || text === '✕') continue;
    const spans = [];
    // The dock supplies its own edge padding. Keep deeper indentation in lists.
    let padding = 2;
    for (let column = from; column < Math.min(end, line.length); column++) {
      const value = line.getCell(column, cell);
      if (!value || value.getWidth() === 0) continue;
      const char = value.getChars() || ' ';
      if (padding > 0 && !char.trim()) {
        padding--;
        continue;
      }
      padding = 0;
      const color = value.getBgColor();
      const marked = !value.isBgDefault() && (color !== background || value.getBgColorMode() !== backgroundMode);
      let kind = value.isStrikethrough() ? 'removed' : '';
      if (marked && !kind) {
        if (value.isBgRGB()) {
          const red = (color >> 16) & 255;
          const green = (color >> 8) & 255;
          const blue = color & 255;
          if (green > Math.max(red, blue) + 12) kind = 'added';
          if (red > Math.max(green, blue) + 12) kind = 'removed';
        } else if (color === 2 || color === 10 || color === 22) {
          kind = 'added';
        } else if (color === 1 || color === 9 || color === 52) {
          kind = 'removed';
        }
      }
      const bold = Boolean(value.isBold());
      const last = spans.at(-1);
      if (last?.kind === kind && last.bold === bold) last.text += char;
      else spans.push({ kind, bold, text: char });
    }
    while (spans.length) {
      const last = spans.at(-1);
      last.text = last.text.trimEnd();
      if (last.text) break;
      spans.pop();
    }
    rows.push(spans);
  }
  while (rows.length && !rows[0].length) rows.shift();
  while (rows.length && !rows.at(-1).length) rows.pop();
  return rows;
}

Object.assign(CodemanApp.prototype, {
  _schedulePlanPanel() {
    if (this._planPanelTimer) return;
    if (this.sessions?.get(this.activeSessionId)?.mode !== 'claude' && !this._planPanel) return;
    this._planPanelTimer = setTimeout(() => {
      this._planPanelTimer = null;
      this._renderPlanPanel();
    }, 100);
  },

  togglePlanPanel() {
    if (!this._planPanel || this._planPanel.sessionId !== this.activeSessionId) return;
    this._hiddenPlanPanels ??= new Set();
    if (!this._hiddenPlanPanels.delete(this.activeSessionId)) this._hiddenPlanPanels.add(this.activeSessionId);
    this._renderPlanPanel();
  },

  _renderPlanPanel() {
    const panel = document.getElementById('sessionPlanPanel');
    const mask = document.getElementById('sessionPlanMask');
    const button = document.querySelector('.btn-reading-pane');
    if (!panel || !mask || !button) return;
    const wrap = panel.parentElement;
    const sessionId = this.activeSessionId;
    const terminal = this.terminal;
    const buffer = terminal?.buffer?.active;
    const eligible =
      this.sessions?.get(sessionId)?.mode === 'claude' &&
      !this._tilesOwnTerminal?.() &&
      !this.activeWebviewId &&
      !this._sessionSwitchMask &&
      !this._isLoadingBuffer &&
      window.innerWidth >= 1024;
    const bounds = eligible ? findPlanPanel(terminal) : null;
    this._planPanel = bounds ? { ...bounds, sessionId } : null;
    const showing = !!bounds && !this._hiddenPlanPanels?.has(sessionId);
    const conversation = this._readingPaneVisible() || document.body.classList.contains('chat-view-showing');
    const liveViewport = buffer && buffer.viewportY === buffer.baseY;
    button.classList.toggle('btn-reading-pane--hidden', !bounds);
    button.setAttribute('aria-expanded', String(showing));
    const label = showing ? 'Hide plan panel' : 'Show plan panel';
    if (button.title !== label) {
      button.title = label;
      button.setAttribute('aria-label', label);
    }
    panel.hidden = !(showing && conversation);
    mask.hidden = !bounds || showing || conversation || !liveViewport;
    wrap.classList.toggle('plan-panel-docked', !panel.hidden);
    wrap.classList.toggle('plan-panel-native', showing && !conversation && liveViewport);

    if (bounds && !conversation && liveViewport) {
      const screen = terminal.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
      if (screen?.width) {
        const origin = wrap.getBoundingClientRect();
        const cellWidth = screen.width / terminal.cols;
        const cellHeight = screen.height / terminal.rows;
        const left = screen.left - origin.left + bounds.start * cellWidth;
        const width = (bounds.end - bounds.start) * cellWidth;
        wrap.style.setProperty('--native-plan-offset', `${origin.width - left}px`);
        if (!mask.hidden) {
          mask.style.left = `${left}px`;
          mask.style.top = `${screen.top - origin.top + bounds.top * cellHeight}px`;
          mask.style.width = `${width}px`;
          mask.style.height = `${(bounds.bottom - bounds.top) * cellHeight}px`;
          mask.style.background = terminal.options.theme?.background || '';
        }
      }
    }

    const content = document.getElementById('sessionPlanContent');
    if (!content) return;
    if (panel.hidden) {
      if (content.firstChild) content.replaceChildren();
      this._planPanelText = null;
      return;
    }
    const rows = readPlanRows(buffer, bounds);
    const signature = JSON.stringify([sessionId, rows]);
    if (this._planPanelText === signature) return;
    this._planPanelText = signature;
    content.replaceChildren(
      ...rows.map((spans) => {
        const row = document.createElement('div');
        row.className = 'session-plan-line';
        for (const { kind, bold, text } of spans) {
          const span = document.createElement(kind === 'added' ? 'ins' : kind === 'removed' ? 'del' : 'span');
          if (bold) {
            const emphasis = document.createElement('strong');
            emphasis.textContent = text;
            span.appendChild(emphasis);
          } else {
            span.textContent = text;
          }
          row.appendChild(span);
        }
        return row;
      })
    );
    content.onwheel = (event) => this._scrollPlanPanel(event);
  },

  _scrollPlanPanel(event) {
    const content = event.currentTarget;
    const bounds = this._planPanel;
    if (
      !bounds ||
      bounds.sessionId !== this.activeSessionId ||
      event.ctrlKey ||
      event.shiftKey ||
      Math.abs(event.deltaX) > Math.abs(event.deltaY)
    )
      return;
    const canScroll =
      event.deltaY < 0 ? content.scrollTop > 0 : content.scrollTop + content.clientHeight < content.scrollHeight - 1;
    if (canScroll) return;
    event.preventDefault();
    const screen = this.terminal.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
    if (!screen?.width) return;
    this.terminal.scrollToBottom();
    this._sendSyntheticSgrWheel(
      screen.left + (((bounds.start + bounds.end) / 2) * screen.width) / this.terminal.cols,
      screen.top + ((bounds.top + 1.5) * screen.height) / this.terminal.rows,
      this._wheelScrollLinesFloat(event)
    );
  },
});
