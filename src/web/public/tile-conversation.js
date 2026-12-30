/** @fileoverview Conversation surface for a session in the Tiles grid. */

Object.assign(CodemanApp.prototype, {
  _mountTileConversation(sessionId, entry, show) {
    const mode = this.sessions.get(sessionId)?.mode;
    const cli = window.__codemanCliCatalog?.find((item) => item.id === mode);
    if (!cli?.transcript || cli.transcript === 'none') return;

    const root = document.createElement('section');
    root.className = 'tile-conversation';
    root.setAttribute('aria-label', 'Conversation');
    root.hidden = true;
    const thread = document.createElement('div');
    thread.className = 'tile-conversation-thread response-viewer-body';
    thread.dataset.sessionId = sessionId;
    thread.setAttribute('data-i18n-skip', '');
    const status = document.createElement('div');
    status.className = 'tile-conversation-status';
    status.setAttribute('role', 'status');
    const form = document.createElement('form');
    const input = document.createElement('textarea');
    input.rows = 2;
    input.placeholder = 'Message the agent';
    input.setAttribute('aria-label', 'Message the agent');
    input.value = this._chatViewDrafts().get(sessionId) || '';
    const send = document.createElement('button');
    send.type = 'submit';
    send.textContent = 'Send';
    form.append(input, send);
    root.append(thread, status, form);
    entry.body.appendChild(root);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tile-btn tile-conversation-toggle';
    entry.header.querySelector('.tile-actions').prepend(button);

    const view = { root, thread, status, form, input, send, button, label: cli.label, keys: [], ready: false };
    entry.conversation = view;
    this._bindResponseViewerInteractions(thread);
    button.addEventListener('pointerdown', (event) => event.stopPropagation());
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      this._setTileConversation(sessionId, entry, root.hidden);
    });
    input.addEventListener('input', () => {
      this._chatViewDrafts().set(sessionId, input.value);
      this._updateTileConversationComposer(sessionId, view);
    });
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      form.requestSubmit();
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this._sendTileConversationPrompt(sessionId, entry);
    });
    this._setTileConversation(sessionId, entry, show);
  },

  _setTileConversation(sessionId, entry, show) {
    const view = entry.conversation;
    const wasShowing = !view.root.hidden;
    view.root.hidden = !show;
    view.button.textContent = show ? 'Terminal' : 'Chat';
    view.button.title = show ? 'Show terminal' : 'Show conversation';
    view.button.setAttribute('aria-label', view.button.title);
    if (entry.tile.terminal?.element) entry.tile.terminal.element.inert = show;
    if (show) {
      entry.el.classList.remove('tile--revealing');
      this._scheduleTileConversation(sessionId, 0);
    } else {
      clearTimeout(view.refreshTimer);
      if (wasShowing) this._connectTile(sessionId);
    }
  },

  _updateTileConversationComposer(sessionId, view) {
    const dialog = this._chatViewDialogPending(sessionId);
    const exited = this._chatViewAgentExited(sessionId);
    view.form.hidden = dialog || exited;
    view.send.disabled = !view.input.value.trim() || view.sending || dialog || exited;
    view.status.textContent = dialog
      ? 'The agent is waiting for your answer in the terminal.'
      : exited
        ? 'The agent has exited.'
        : view.sending
          ? 'Sending…'
          : view.error || '';
    view.status.hidden = !view.status.textContent;
  },

  _scheduleTileConversation(sessionId, delay = 350) {
    const entry = this._tileGrid?.tiles?.get(sessionId);
    const view = entry?.conversation;
    if (!view || view.root.hidden) return;
    this._updateTileConversationComposer(sessionId, view);
    clearTimeout(view.refreshTimer);
    view.refreshTimer = setTimeout(() => this._loadTileConversation(sessionId, entry), delay);
  },

  async _loadTileConversation(sessionId, entry) {
    const view = entry.conversation;
    const current = () => this._tileGrid?.tiles?.get(sessionId) === entry && !view.root.hidden;
    if (!current()) return;
    if (view.loading) {
      view.reload = true;
      return;
    }
    view.loading = true;
    try {
      const data = await this._apiJson(`/api/sessions/${encodeURIComponent(sessionId)}/last-response?context=full`);
      if (!current()) return;
      if (!data) {
        if (!view.ready) view.thread.textContent = 'Could not load the conversation. Open Terminal to continue.';
        return;
      }
      const helpers = window.CodemanChatView;
      const raw =
        Array.isArray(data.messages) && data.messages.length
          ? data.messages
          : typeof data.text === 'string' && data.text.trim()
            ? [{ role: 'assistant', text: data.text }]
            : [];
      const messages = helpers.visibleMessages(raw).slice(-120);
      const keys = messages.map(helpers.messageKey);
      const plan = helpers.renderPlan(view.keys, keys);
      if (view.ready && plan.mode === 'none') return;
      const atBottom = !view.ready || view.thread.scrollHeight - view.thread.scrollTop - view.thread.clientHeight < 48;
      view.ready = true;
      view.keys = keys;
      if (plan.mode !== 'append') view.thread.replaceChildren();
      if (!messages.length) {
        view.thread.textContent = 'No messages yet.';
        return;
      }
      if (view.thread.childElementCount === 0) view.thread.textContent = '';
      for (let index = plan.mode === 'append' ? plan.from : 0; index < messages.length; index++) {
        const message = messages[index];
        view.thread.appendChild(this._buildResponseViewerMessage(message.text, message.role, view.label, message));
      }
      if (atBottom) view.thread.scrollTop = view.thread.scrollHeight;
    } finally {
      view.loading = false;
      if (view.reload && current()) {
        view.reload = false;
        this._scheduleTileConversation(sessionId);
      }
    }
  },

  async _sendTileConversationPrompt(sessionId, entry) {
    const view = entry.conversation;
    const value = view.input.value;
    const payload = window.CodemanChatView.sendPayload(value);
    if (
      !payload ||
      view.send.disabled ||
      view.sending ||
      view.root.hidden ||
      this._chatViewDialogPending(sessionId) ||
      this._chatViewAgentExited(sessionId)
    )
      return;
    const limit = window.CodemanInputLimit?.FRAME_MAX_CHARS;
    if (limit && payload.length > limit) {
      view.error = 'The message is too long.';
      this._updateTileConversationComposer(sessionId, view);
      return;
    }
    view.sending = true;
    view.error = '';
    this._updateTileConversationComposer(sessionId, view);
    try {
      const { sent, refusal } = await this._postConversationPrompt(sessionId, payload);
      if (sent) {
        if (view.input.value === value) view.input.value = '';
        if (this._chatViewDrafts().get(sessionId) === value) this._chatViewDrafts().delete(sessionId);
        this._scheduleTileConversation(sessionId);
      } else {
        view.error = refusal ? `Message not sent: ${refusal}` : 'Delivery could not be confirmed.';
      }
    } finally {
      view.sending = false;
      this._updateTileConversationComposer(sessionId, view);
    }
  },
});
