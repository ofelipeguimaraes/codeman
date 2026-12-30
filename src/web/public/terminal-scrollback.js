// A fullscreen agent keeps older messages in its own transcript, outside the
// terminal buffer. Read that history into a native browser scroller while the
// live terminal stays mounted underneath it.
(function (global) {
  const REFRESH_MS = 15_000;
  const MESSAGES_PER_BATCH = 80;

  class TerminalScrollback {
    static supports(session, payload) {
      return (
        payload?.paneUsesAlternateScreen === true &&
        !!session &&
        (session.mode === 'codex' || session.mode === 'claude') &&
        !session.remote &&
        !session.docker &&
        !session.adopt
      );
    }

    constructor(app, mount, terminal, sessionId) {
      this.app = app;
      this.terminal = terminal;
      this.sessionId = sessionId;
      this.lastRead = -Infinity;
      this.pendingPixels = 0;
      this.root = document.createElement('div');
      this.root.className = 'terminal-scrollback';
      this.root.hidden = true;
      this.scroller = document.createElement('div');
      this.scroller.className = 'terminal-scrollback-content';
      this.scroller.setAttribute('role', 'region');
      this.scroller.setAttribute('aria-label', app._chatViewT('Terminal history'));
      this.scroller.dataset.sessionId = sessionId;
      this.scroller.tabIndex = 0;
      this.live = document.createElement('button');
      this.live.type = 'button';
      this.live.className = 'terminal-scrollback-live';
      this.live.textContent = app._chatViewT('Return to live terminal');
      this.live.addEventListener('click', () => this.close(true));
      this.root.append(this.scroller, this.live);
      mount.append(this.root);
      this.mount = mount;
      app._bindResponseViewerInteractions(this.scroller);

      this.scroller.addEventListener(
        'scroll',
        () => {
          if (this.root.hidden) return;
          if (this.scroller.scrollTop >= this.maxScroll() - 1) {
            this.close(this.root.contains(document.activeElement));
          } else if (this.scroller.scrollTop < this.scroller.clientHeight) {
            this.prependOlder();
          }
        },
        { passive: true }
      );
      this.onKeydown = (event) => {
        this.pendingPixels = 0;
        if (this.root.hidden) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          this.close(true);
        } else if (this.terminal.element?.contains(event.target)) {
          // The wheel didn't take focus away from xterm. Show the live prompt
          // again and let the original key event reach it.
          this.close(false);
        }
      };
      mount.addEventListener('keydown', this.onKeydown, true);
    }

    maxScroll() {
      return Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
    }

    canOpen() {
      return (
        this.app.tabAlerts?.get(this.sessionId) !== 'action' &&
        !this.app._codexMenuOpen?.({ terminal: this.terminal, sessionId: this.sessionId })
      );
    }

    close(focus) {
      this.pendingPixels = 0;
      this.root.hidden = true;
      if (focus) this.terminal.focus();
    }

    destroy() {
      this.request?.abort();
      this.mount.removeEventListener('keydown', this.onKeydown, true);
      this.root.remove();
    }

    async load() {
      if (this.request || Date.now() - this.lastRead < REFRESH_MS) return;
      this.lastRead = Date.now();
      const controller = new AbortController();
      this.request = controller;
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const id = encodeURIComponent(this.sessionId);
        const data = await this.app._apiJson(`/api/sessions/${id}/last-response?context=full`, {
          signal: controller.signal,
        });
        if (controller.signal.aborted || !Array.isArray(data?.messages)) return;
        this.messages = global.CodemanChatView.visibleMessages(data.messages);
        if (this.root.hidden) {
          this.prepare();
          if (this.pendingPixels < 0 && this.canOpen()) this.open(this.pendingPixels);
        }
      } catch {
        // A missing or unreachable transcript lets the terminal handle the next gesture.
      } finally {
        clearTimeout(timeout);
        this.pendingPixels = 0;
        this.request = null;
      }
    }

    build(messages) {
      const fragment = document.createDocumentFragment();
      for (const message of messages) {
        const row = document.createElement('div');
        row.className = 'terminal-scrollback-entry';
        row.dataset.role = message.role;
        const body = document.createElement('div');
        body.className = 'rv-text terminal-scrollback-text';
        if (message.role === 'user') {
          body.textContent = global.CodemanChatView.promptText(message.text);
        } else {
          const template = document.createElement('template');
          template.innerHTML = this.app._renderMarkdown(message.text, { localFileLinks: true });
          for (const media of template.content.querySelectorAll('img, video, audio')) {
            media.replaceWith(document.createTextNode(media.getAttribute('alt') || ''));
          }
          body.append(template.content);
          this.app._linkifyFilePaths(body);
          this.app._applyBlockDirection(body);
        }
        row.append(body);
        fragment.append(row);
      }
      return fragment;
    }

    prepare() {
      if (this.rendered === this.messages) return;
      this.rendered = this.messages;
      this.firstRendered = Math.max(0, this.rendered.length - MESSAGES_PER_BATCH);
      this.scroller.replaceChildren(this.build(this.rendered.slice(this.firstRendered)));
    }

    prependOlder() {
      if (!this.firstRendered) return;
      const before = this.scroller.scrollHeight;
      const previousTop = this.scroller.scrollTop;
      const first = Math.max(0, this.firstRendered - MESSAGES_PER_BATCH);
      this.scroller.prepend(this.build(this.rendered.slice(first, this.firstRendered)));
      this.firstRendered = first;
      this.scroller.scrollTop = previousTop + this.scroller.scrollHeight - before;
    }

    open(pixels) {
      if (!this.messages?.length) return false;
      this.prepare();
      const options = this.terminal.options;
      const style = this.root.style;
      style.setProperty('--scrollback-bg', options.theme.background);
      style.setProperty('--scrollback-fg', options.theme.foreground);
      style.setProperty('--scrollback-link', options.theme.brightBlue || options.theme.blue);
      style.fontFamily = options.fontFamily;
      style.fontSize = `${options.fontSize}px`;
      style.lineHeight = `${global.CodemanTerminalInput.localCellHeight(this.terminal)}px`;
      this.root.hidden = false;
      while (this.firstRendered && this.maxScroll() < Math.abs(pixels)) this.prependOlder();
      const max = this.maxScroll();
      if (!max) {
        this.close(false);
        return false;
      }
      this.scroller.scrollTop = Math.max(0, max + Math.min(-2, pixels));
      return true;
    }

    // Once open, wheel events land directly on the native scroller. This
    // handler only moves it into place for the first upward gesture.
    wheel(event) {
      if (event.shiftKey || event.ctrlKey || Math.abs(event.deltaX || 0) > Math.abs(event.deltaY || 0)) return false;
      const height = global.CodemanTerminalInput.localCellHeight(this.terminal);
      const pixels = global.CodemanTerminalInput.localWheelLines(event, this.terminal) * height;
      if (pixels >= 0) {
        this.pendingPixels = 0;
        return false;
      }
      if (!this.canOpen()) return false;
      const opened = this.open(pixels);
      void this.load();
      if (opened) return true;
      if (!this.request || this.messages?.length) return false;
      this.pendingPixels = Math.max(this.pendingPixels + pixels, -this.mount.clientHeight);
      return true;
    }
  }

  global.CodemanTerminalScrollback = TerminalScrollback;
})(window);
