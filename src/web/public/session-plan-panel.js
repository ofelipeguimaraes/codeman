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

  openPlanInTerminal() {
    if (document.body.classList.contains('chat-view-showing')) this.setChatViewMode(this.activeSessionId, 'terminal');
    if (this._readingPaneVisible()) this.toggleReadingPane();
    this.terminal?.scrollToBottom();
    this.terminal?.focus();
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
    const rows = Array.from({ length: bounds.bottom - bounds.top }, (_, index) => bounds.top + index);
    const start = bounds.start + Number(bounds.border);
    const text = rows.map((row) => buffer.getLine(bounds.base + row)?.translateToString(true, start, bounds.end));
    const footerCell = buffer.getLine(bounds.base + bounds.footer)?.getCell(bounds.start);
    const background = footerCell && this._readingPaneCellColor(footerCell, false);
    const signature = JSON.stringify([
      sessionId,
      start,
      bounds.end,
      document.documentElement.dataset.skin,
      background,
      text,
    ]);
    if (this._planPanelText === signature) return;
    this._planPanelText = signature;
    panel.style.setProperty('--plan-surface', background || 'var(--bg-dark)');
    panel.style.color = terminal.options.theme?.foreground || '';
    content.replaceChildren(...this._buildReadingPaneLiveRows(rows, text, { ...bounds, start }));
    content.onwheel = (event) => this._scrollPlanPanel(event);
  },

  _scrollPlanPanel(event) {
    const bounds = this._planPanel;
    if (
      !bounds ||
      bounds.sessionId !== this.activeSessionId ||
      event.ctrlKey ||
      event.shiftKey ||
      Math.abs(event.deltaX) > Math.abs(event.deltaY)
    )
      return;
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
