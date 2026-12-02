/**
 * @fileoverview Subagent cards in the conversation view (reading-pane.js).
 *
 * While the shown session has Claude Code subagents (Task / background agents,
 * tracked by the server's subagent watcher and kept in `this.subagents` by
 * panels-ui.js), the conversation grows cards for them: on a wide screen in the
 * empty space left and right of the conversation column, on a narrow one (phone,
 * small window) as a strip of chips under the view's header. With no subagent the
 * view is exactly what it was. Cards fade and rise in, and fade out, never pop.
 *
 * - The MAIN card stands for the session itself ("you are here"): it only informs
 *   while the main conversation is shown, and brings it back while a subagent's is.
 * - A subagent card shows its task, whether it works, its model, tokens, tool calls
 *   and its last action; clicking it shows THAT agent's conversation in the view,
 *   read only (`GET /api/sessions/:id/subagents/:agentId/conversation`, the same
 *   transcript reader as the session's own). A subagent takes no input of its own:
 *   only its parent can talk to it, so the composer is locked while one is shown.
 * - A card stays for `AGENT_CARD_LINGER_MS` after its agent finished, then leaves.
 *
 * Only names and numbers from the watcher are drawn, via textContent; the agent's
 * messages render through `_renderReadingPane` (marked + DOMPurify), like the
 * session's own.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency reading-pane.js (_readingPaneVisible, _renderReadingPane, _loadReadingPane),
 *   panels-ui.js (subagents, subagentActivity, subagentParentMap), app.js (sessions, formatTokens)
 * @loadorder after reading-pane.js
 */

/** How long a finished subagent keeps its card. */
const AGENT_CARD_LINGER_MS = 10 * 60 * 1000;
/** How long a leaving card fades before it is removed (matches the CSS). */
const AGENT_CARD_LEAVE_MS = 260;
/** A shown subagent's conversation is re-read this often while it works. */
const AGENT_VIEW_POLL_MS = 3000;

Object.assign(CodemanApp.prototype, {
  /** The subagents of the shown session that deserve a card, oldest first. */
  _readingPaneAgentsFor(sessionId) {
    if (!sessionId || !this.subagents) return [];
    const now = Date.now();
    const list = [];
    // The Claude conversation id names the parent at once; the parent map
    // (panels-ui.js) is filled later, after its stored copy loads.
    const claudeId = this.sessions?.get(sessionId)?.claudeSessionId;
    for (const agent of this.subagents.values()) {
      const parent = this.subagentParentMap?.get(agent.agentId) || agent.parentSessionId;
      if (parent !== sessionId && !(claudeId && agent.sessionId === claudeId)) continue;
      const last = Number(agent.lastActivityAt) || Date.parse(agent.startedAt) || 0;
      const recent = agent.status !== 'completed' || now - last < AGENT_CARD_LINGER_MS;
      if (recent || agent.agentId === this._readingPaneAgentView) list.push(agent);
    }
    return list.sort((a, b) => (Date.parse(a.startedAt) || 0) - (Date.parse(b.startedAt) || 0));
  },

  /** Short words for what a subagent last did, from its newest tool call. */
  _readingPaneAgentLastAction(agentId) {
    const activity = this.subagentActivity?.get(agentId) || [];
    for (let i = activity.length - 1; i >= 0; i--) {
      const entry = activity[i];
      if (entry?.type !== 'tool' || !entry.tool) continue;
      const input = entry.input || {};
      const target =
        (typeof input.file_path === 'string' && input.file_path.split('/').pop()) ||
        (typeof input.path === 'string' && input.path.split('/').pop()) ||
        (typeof input.pattern === 'string' && input.pattern) ||
        (typeof input.command === 'string' && input.command) ||
        (typeof input.description === 'string' && input.description) ||
        (typeof input.url === 'string' && input.url) ||
        '';
      return `${entry.tool}${target ? ' ' + target : ''}`.slice(0, 80);
    }
    return '';
  },

  /** How many of the shown session's subagents still work (the activity row counts them). */
  _readingPaneRunningAgents() {
    return this._readingPaneAgentsFor(this.activeSessionId).filter((a) => a.status !== 'completed').length;
  },

  /** Draw, update or remove the cards to match the shown session's subagents. */
  renderReadingPaneAgents() {
    if (this._readingPaneAgentsFrame) return;
    this._readingPaneAgentsFrame = requestAnimationFrame(() => {
      this._readingPaneAgentsFrame = null;
      this._drawReadingPaneAgents();
      // The activity row counts running subagents too.
      this._scheduleReadingPaneChrome?.(0);
    });
  },

  _readingPaneAgentsHost() {
    let host = document.getElementById('readingPaneAgents');
    if (host) return host;
    const pane = document.getElementById('readingPane');
    const head = pane?.querySelector('.reading-pane-head');
    if (!pane || !head) return null;
    host = document.createElement('div');
    host.className = 'rp-agents';
    host.id = 'readingPaneAgents';
    host.hidden = true;
    host.setAttribute('data-i18n-skip', '');
    const left = document.createElement('div');
    left.className = 'rp-agents-rail rp-agents-rail--left';
    const right = document.createElement('div');
    right.className = 'rp-agents-rail rp-agents-rail--right';
    host.append(left, right);
    head.after(host);
    host.addEventListener('click', (e) => {
      const card = e.target.closest?.('.rp-agent-card');
      if (!card || card.getAttribute('aria-disabled') === 'true') return;
      if (card.dataset.agent) this.showReadingPaneAgent(card.dataset.agent);
      else this.showReadingPaneMain();
    });
    return host;
  },

  _drawReadingPaneAgents() {
    const host = this._readingPaneAgentsHost();
    if (!host) return;
    const sessionId = this.activeSessionId;
    const agents = this._readingPaneVisible() ? this._readingPaneAgentsFor(sessionId) : [];
    // A shown subagent that is gone (its card expired, the session switched) hands
    // the view back to the main conversation.
    if (this._readingPaneAgentView && !agents.some((a) => a.agentId === this._readingPaneAgentView)) {
      this.showReadingPaneMain();
    }
    const pane = document.getElementById('readingPane');
    pane?.classList.toggle('reading-pane--agents', agents.length > 0);
    const [left, right] = host.querySelectorAll('.rp-agents-rail');
    const wanted = new Map();
    wanted.set('main', left);
    // The main card opens the left rail; the subagents alternate right, left, right…
    agents.forEach((agent, i) => wanted.set(agent.agentId, i % 2 === 0 ? right : left));
    if (!agents.length) wanted.clear();

    // Leave: cards no longer wanted fade out, then go.
    for (const card of host.querySelectorAll('.rp-agent-card:not(.rp-agent-card--leaving)')) {
      const key = card.dataset.agent || 'main';
      if (!wanted.has(key)) {
        card.classList.add('rp-agent-card--leaving');
        setTimeout(() => card.remove(), AGENT_CARD_LEAVE_MS);
      }
    }
    if (!agents.length) {
      clearTimeout(this._readingPaneAgentsHideTimer);
      this._readingPaneAgentsHideTimer = setTimeout(() => {
        if (!host.querySelector('.rp-agent-card:not(.rp-agent-card--leaving)')) host.hidden = true;
      }, AGENT_CARD_LEAVE_MS);
      this._stopReadingPaneAgentsClock();
      return;
    }
    clearTimeout(this._readingPaneAgentsHideTimer);
    host.hidden = false;

    // Enter / update in place (an update never replays the entrance).
    const session = this.sessions?.get(sessionId);
    this._placeReadingPaneAgentCard(host, 'main', left, (card) => this._fillReadingPaneMainCard(card, session));
    for (const agent of agents) {
      this._placeReadingPaneAgentCard(host, agent.agentId, wanted.get(agent.agentId), (card) =>
        this._fillReadingPaneAgentCard(card, agent)
      );
    }
    this._startReadingPaneAgentsClock();
  },

  _placeReadingPaneAgentCard(host, key, rail, fill) {
    let card = [...host.querySelectorAll('.rp-agent-card:not(.rp-agent-card--leaving)')].find(
      (c) => (c.dataset.agent || 'main') === key
    );
    if (!card) {
      card = document.createElement('button');
      card.type = 'button';
      card.className = 'rp-agent-card rp-agent-card--entering';
      if (key !== 'main') card.dataset.agent = key;
      else card.classList.add('rp-agent-card--main');
      const top = document.createElement('span');
      top.className = 'rp-agent-top';
      const dot = document.createElement('span');
      dot.className = 'rp-agent-dot';
      const name = document.createElement('span');
      name.className = 'rp-agent-name';
      top.append(dot, name);
      const meta = document.createElement('span');
      meta.className = 'rp-agent-meta';
      const action = document.createElement('span');
      action.className = 'rp-agent-action';
      card.append(top, meta, action);
      card.addEventListener('animationend', () => card.classList.remove('rp-agent-card--entering'), { once: true });
    }
    if (card.parentElement !== rail) rail.appendChild(card);
    fill(card);
  },

  _fillReadingPaneMainCard(card, session) {
    const viewing = !!this._readingPaneAgentView;
    const busy = session?.status === 'busy';
    card.dataset.state = busy ? 'working' : 'idle';
    card.classList.toggle('rp-agent-card--current', !viewing);
    card.setAttribute('aria-disabled', String(!viewing));
    card.title = viewing ? 'Back to the main conversation' : 'The main conversation (shown)';
    card.querySelector('.rp-agent-name').textContent = session ? this.getSessionName(session) : 'Main conversation';
    card.querySelector('.rp-agent-meta').textContent = `Main conversation · ${busy ? 'working' : 'idle'}`;
    card.querySelector('.rp-agent-action').textContent = viewing ? '← Back to the conversation' : 'You are here';
  },

  _fillReadingPaneAgentCard(card, agent) {
    const state = agent.status === 'completed' ? 'done' : agent.status === 'idle' ? 'idle' : 'working';
    const viewing = this._readingPaneAgentView === agent.agentId;
    card.dataset.state = state;
    card.classList.toggle('rp-agent-card--current', viewing);
    card.setAttribute('aria-disabled', String(viewing));
    card.setAttribute('aria-pressed', String(viewing));
    const name = (agent.description || 'Subagent').replace(/\s+/g, ' ').trim();
    card.title = viewing ? `${name} (shown)` : `Show what this agent is doing: ${name}`;
    card.querySelector('.rp-agent-name').textContent = name;
    const tokens = (Number(agent.totalInputTokens) || 0) + (Number(agent.totalOutputTokens) || 0);
    const parts = [state === 'done' ? 'done' : state === 'idle' ? 'waiting' : 'working'];
    if (agent.modelShort) parts.push(agent.modelShort);
    if (tokens) parts.push(`${this.formatTokens ? this.formatTokens(tokens) : tokens} tok`);
    if (agent.toolCallCount) parts.push(`${agent.toolCallCount} tools`);
    card.querySelector('.rp-agent-meta').textContent = parts.join(' · ');
    card.querySelector('.rp-agent-action').textContent = this._readingPaneAgentLastAction(agent.agentId);
  },

  /** Re-check the cards every 30 s while any is shown, so a finished agent's card expires. */
  _startReadingPaneAgentsClock() {
    if (this._readingPaneAgentsClock) return;
    this._readingPaneAgentsClock = setInterval(() => this.renderReadingPaneAgents(), 30000);
  },

  _stopReadingPaneAgentsClock() {
    clearInterval(this._readingPaneAgentsClock);
    this._readingPaneAgentsClock = null;
  },

  /** Show one subagent's conversation in the view, read only. */
  showReadingPaneAgent(agentId) {
    if (!agentId || this._readingPaneAgentView === agentId) return;
    this._readingPaneAgentView = agentId;
    this._readingPaneSignature = '';
    this._readingPaneStickToBottom = true;
    this._applyReadingPaneAgentMode();
    this._loadReadingPane();
    clearInterval(this._readingPaneAgentPoll);
    this._readingPaneAgentPoll = setInterval(() => {
      const agent = this.subagents?.get(this._readingPaneAgentView);
      if (agent && agent.status !== 'completed' && document.visibilityState !== 'hidden') this._loadReadingPane();
    }, AGENT_VIEW_POLL_MS);
  },

  /** Back to the session's own conversation. */
  showReadingPaneMain() {
    if (!this._readingPaneAgentView) return;
    this._readingPaneAgentView = null;
    clearInterval(this._readingPaneAgentPoll);
    this._readingPaneAgentPoll = null;
    this._readingPaneSignature = '';
    this._readingPaneStickToBottom = true;
    this._applyReadingPaneAgentMode();
    this._loadReadingPane();
  },

  /** The composer, the title and the cards follow which conversation is shown. */
  _applyReadingPaneAgentMode() {
    const agentId = this._readingPaneAgentView;
    const pane = document.getElementById('readingPane');
    pane?.classList.toggle('reading-pane--agent-view', !!agentId);
    const title = pane?.querySelector('.reading-pane-title');
    const agent = agentId ? this.subagents?.get(agentId) : null;
    if (title) title.textContent = agent ? 'Subagent' : 'Conversation';
    const composer = pane?.querySelector('.reading-pane-composer');
    let banner = document.getElementById('readingPaneAgentBanner');
    if (agentId && composer) {
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'readingPaneAgentBanner';
        banner.className = 'rp-agent-banner';
        const text = document.createElement('span');
        text.className = 'rp-agent-banner-text';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'rp-agent-banner-back';
        back.textContent = 'Back to the conversation';
        back.addEventListener('click', () => this.showReadingPaneMain());
        banner.append(text, back);
        composer.prepend(banner);
      }
      const name = (agent?.description || 'Subagent').replace(/\s+/g, ' ').trim();
      const text = banner.querySelector('.rp-agent-banner-text');
      text.textContent = `Read only · ${name}`;
      text.title = 'A subagent takes no input: only the main agent talks to it.';
    } else {
      banner?.remove();
    }
    const input = document.getElementById('readingPaneInput');
    if (input) input.disabled = !!agentId;
    this.renderReadingPaneAgents();
  },

  /** Read the shown subagent's conversation (called by _loadReadingPane). */
  async _loadReadingPaneAgent(sessionId, agentId) {
    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(agentId)}/conversation`
      );
      const body = await res.json();
      if (sessionId !== this.activeSessionId || agentId !== this._readingPaneAgentView) return;
      if (!body?.success) {
        this.showReadingPaneMain();
        return;
      }
      const messages = (Array.isArray(body.data?.messages) ? body.data.messages : []).filter(
        (msg) =>
          msg && (msg.role === 'user' || msg.role === 'assistant') && typeof msg.text === 'string' && msg.text.trim()
      );
      this._renderReadingPane(`${sessionId}#${agentId}`, messages.slice(-READING_PANE_MAX_MESSAGES), [], {
        agentView: true,
      });
    } catch (err) {
      console.warn('[ReadingPane] subagent read failed:', err);
    }
  },
});
