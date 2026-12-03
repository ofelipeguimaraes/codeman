/**
 * @fileoverview Subagent cards in the conversation view (reading-pane.js).
 *
 * While the shown session has (or had) Claude Code subagents (Task / background
 * agents, tracked by the server's subagent watcher and kept in `this.subagents` by
 * panels-ui.js), the conversation grows cards for them. On a wide pane the MAIN
 * agent's card stands alone on the left and the subagents stack on the right,
 * newest on top; on a narrow one (phone, small window) they form one strip under
 * the header. With no subagent the view is exactly what it was.
 *
 * Each card is a person, not a log line: an avatar (the install's own tab icon,
 * the main agent in its own colours and every subagent in another palette of the
 * same catalogue), a first name picked from the agent id, and one plain sentence of
 * what it is doing, worded from its latest step ("Running a command", "Reading
 * app.js"). A card stays after its agent finished until the user closes it (×,
 * or "Clear finished"); that list is kept per device (`codeman:rpAgentCards`),
 * because the page forgets finished agents after half an hour.
 *
 * The right rail scrolls without a scrollbar: drag it (with momentum) or use the
 * wheel, and once it overflows the cards near its edges shrink, tilt and fade like
 * a reel. Cards rise and fade in, and fade out, never pop.
 *
 * Clicking a subagent card shows THAT agent in the view, read only: its messages
 * and every step it took (`GET /api/sessions/:id/subagents/:agentId/conversation`,
 * a timeline from src/subagent-timeline.ts), with the same activity row as the
 * main conversation ("Running a command…", "Thinking…") whose card shows the step
 * under way. A subagent takes no input of its own: only its parent talks to it,
 * so the composer is locked while one is shown.
 *
 * Only names, numbers and short strings are drawn, via textContent; the agent's
 * messages render through `_renderReadingPane` (marked + DOMPurify), like the
 * session's own.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency reading-pane.js (_readingPaneVisible, _renderReadingPane, _loadReadingPane),
 *   panels-ui.js (subagents, subagentActivity, subagentParentMap), settings-ui.js
 *   (_faviconCatalog, _faviconIds, _faviconDataUrl), app.js (sessions, getSessionName)
 * @loadorder after reading-pane.js
 */

/** How long a leaving card fades before it is removed (matches the CSS). */
const AGENT_CARD_LEAVE_MS = 260;
/** A shown subagent's timeline is re-read this often while it works. */
const AGENT_VIEW_POLL_MS = 3000;
/** A remembered agent the page no longer tracks and that was quiet this long counts as finished. */
const AGENT_STALE_MS = 10 * 60 * 1000;
/** The per-device list of cards: at most this many per session, and this many sessions. */
const AGENT_STORE_KEY = 'codeman:rpAgentCards';
const AGENT_STORE_PER_SESSION = 200;
const AGENT_STORE_SESSIONS = 30;
/** The chosen name pack's names (agent-name-packs.js), the default pack when unknown. */
function rpAgentNames(packId) {
  const packs = typeof AGENT_NAME_PACKS !== 'undefined' ? AGENT_NAME_PACKS : [];
  const pack = packs.find((p) => p.id === packId) || packs.find((p) => p.id === 'common') || packs[0];
  return pack?.names?.length ? pack.names : ['Helper'];
}

function rpAgentHash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** The step sentences `_rpStepT()` translates whole, and the ones that carry a name. */
const RP_STEP_FIXED = new Set([
  'Running a command',
  'Ran a command',
  'Checking on a command',
  'Checked on a command',
  'Reading a file',
  'Read a file',
  'Editing a file',
  'Edited a file',
  'Writing a file',
  'Wrote a file',
  'Searching the code',
  'Searched the code',
  'Looking for files',
  'Looked for files',
  'Searching the web',
  'Searched the web',
  'Reading a web page',
  'Read a web page',
  'Asking a helper',
  'Asked a helper',
  'Planning the next steps',
  'Updated the plan',
  'Finished',
  'Waiting',
  'Working',
  'Thinking about the next step',
  'Getting started',
]);
const RP_STEP_WITH_NAME = /^(Reading|Read|Editing|Edited|Writing|Wrote|Using|Used) (.+)$/;

function rpBaseName(path) {
  return typeof path === 'string' && path ? path.replace(/\/+$/, '').split('/').pop() : '';
}

Object.assign(CodemanApp.prototype, {
  // ── What a step is, in words a person reads ─────────────────────────────

  /**
   * One step in plain words: `{ now, past, detail }` ("Running a command" /
   * "Ran a command" / its description or command). Pure.
   */
  _readingPaneStepWords(tool, input = {}) {
    const file = rpBaseName(input.file_path || input.path);
    const name = String(tool || '');
    const say = (now, past, detail = '') => ({ now, past, detail });
    switch (name) {
      case 'Bash':
        return say('Running a command', 'Ran a command', input.description || input.command || '');
      case 'BashOutput':
      case 'TaskOutput':
      case 'Monitor':
        return say('Checking on a command', 'Checked on a command');
      case 'Read':
        return say(file ? `Reading ${file}` : 'Reading a file', file ? `Read ${file}` : 'Read a file');
      case 'Edit':
      case 'MultiEdit':
      case 'NotebookEdit':
        return say(file ? `Editing ${file}` : 'Editing a file', file ? `Edited ${file}` : 'Edited a file');
      case 'Write':
        return say(file ? `Writing ${file}` : 'Writing a file', file ? `Wrote ${file}` : 'Wrote a file');
      case 'Grep':
        return say('Searching the code', 'Searched the code', input.pattern || '');
      case 'Glob':
        return say('Looking for files', 'Looked for files', input.pattern || '');
      case 'WebSearch':
        return say('Searching the web', 'Searched the web', input.query || '');
      case 'WebFetch': {
        let host = '';
        try {
          host = new URL(input.url).host;
        } catch {
          /* not a URL */
        }
        return say('Reading a web page', 'Read a web page', host);
      }
      case 'Task':
      case 'Agent':
        return say('Asking a helper', 'Asked a helper', input.description || '');
      case 'TodoWrite':
        return say('Planning the next steps', 'Updated the plan');
      default: {
        const mcp = /^mcp__.+?__(.+)$/.exec(name);
        const label = (mcp ? mcp[1] : name).replace(/[_-]+/g, ' ').trim() || 'a tool';
        return say(`Using ${label}`, `Used ${label}`, input.description || '');
      }
    }
  },

  /**
   * A step sentence from `_readingPaneStepWords()`/`_readingPaneAgentDoing()` in the
   * page's language. Those stay English, because they are compared ("Getting started")
   * and kept in the per-device store, so they are translated only where they are shown.
   * A trailing "…" is kept; a file or tool name is filled into its slot untouched.
   */
  _rpStepT(text) {
    const source = String(text || '');
    const dots = source.endsWith('…') ? '…' : '';
    const base = dots ? source.slice(0, -1) : source;
    if (RP_STEP_FIXED.has(base)) return this._rpT(base) + dots;
    const m = base.match(RP_STEP_WITH_NAME);
    if (m) return this._rpT(`${m[1]} {name}`, { name: m[2] }) + dots;
    return source;
  },

  /** What a live subagent is doing right now, in one sentence, from its newest events. */
  _readingPaneAgentDoing(agentId, status) {
    if (status === 'completed') return 'Finished';
    if (status === 'idle') return 'Waiting';
    const activity = this.subagentActivity?.get(agentId) || [];
    for (let i = activity.length - 1; i >= 0; i--) {
      const entry = activity[i];
      if (entry?.type === 'tool_result') return 'Thinking about the next step';
      if (entry?.type === 'tool' && entry.tool) return this._readingPaneStepWords(entry.tool, entry.input || {}).now;
    }
    return 'Getting started';
  },

  // ── The per-device list of cards ────────────────────────────────────────

  _readingPaneAgentStore() {
    if (this._rpAgentStoreCache) return this._rpAgentStoreCache;
    let store = {};
    try {
      const parsed = JSON.parse(localStorage.getItem(AGENT_STORE_KEY) || '{}');
      if (parsed && typeof parsed === 'object') store = parsed;
    } catch {
      /* a broken entry starts a fresh list */
    }
    this._rpAgentStoreCache = store;
    return store;
  },

  _saveReadingPaneAgentStore() {
    clearTimeout(this._rpAgentStoreTimer);
    this._rpAgentStoreTimer = setTimeout(() => {
      const store = this._readingPaneAgentStore();
      const sessions = Object.entries(store)
        .map(([id, agents]) => [id, Math.max(0, ...Object.values(agents).map((a) => a.lastAt || 0))])
        .sort((a, b) => b[1] - a[1]);
      for (const [id] of sessions.slice(AGENT_STORE_SESSIONS)) delete store[id];
      for (const agents of Object.values(store)) {
        const ids = Object.keys(agents).sort((a, b) => (agents[b].startedAt || 0) - (agents[a].startedAt || 0));
        for (const id of ids.slice(AGENT_STORE_PER_SESSION)) delete agents[id];
      }
      try {
        localStorage.setItem(AGENT_STORE_KEY, JSON.stringify(store));
      } catch {
        /* storage full: the cards still show for this page */
      }
    }, 400);
  },

  /** Bring the remembered cards of a session up to date with the agents the page tracks. */
  _syncReadingPaneAgents(sessionId) {
    const store = this._readingPaneAgentStore();
    const known = store[sessionId] || {};
    const claudeId = this.sessions?.get(sessionId)?.claudeSessionId;
    let changed = false;
    // Oldest first, so names and colours are handed out in the order the agents started
    // (the same on every device).
    const mine = [...(this.subagents?.values() || [])]
      .filter((agent) => this._readingPaneAgentBelongs(agent, claudeId))
      .sort((a, b) => (Date.parse(a.startedAt) || 0) - (Date.parse(b.startedAt) || 0));
    // A card an earlier version filed under the wrong session (the page's parent map
    // falls back to whichever tab was active) leaves once the agent's real session is known.
    for (const id of Object.keys(known)) {
      const agent = this.subagents?.get(id);
      if (agent && !this._readingPaneAgentBelongs(agent, claudeId)) {
        delete known[id];
        changed = true;
      }
    }
    // A new name pack renames the cards already shown, oldest first, as if they had
    // started under it.
    const pack = this._readingPaneAgentNamePack();
    const stale = Object.entries(known)
      .filter(([, card]) => card.pack !== pack)
      .sort(([, a], [, b]) => (a.startedAt || 0) - (b.startedAt || 0));
    for (const [id, card] of stale) {
      card.name = undefined;
      card.name = this._pickReadingPaneAgentName(id, known, pack);
      card.pack = pack;
      changed = true;
    }
    for (const agent of mine) {
      let card = known[agent.agentId];
      if (!card) {
        card = known[agent.agentId] = {
          pack,
          name: this._pickReadingPaneAgentName(agent.agentId, known, pack),
          palette: this._pickReadingPaneAgentPalette(known),
          startedAt: Date.parse(agent.startedAt) || Date.now(),
        };
        changed = true;
      }
      if (card.dismissed) continue;
      let doing = this._readingPaneAgentDoing(agent.agentId, agent.status);
      // The page saw none of its steps (it opened after they happened): ask its timeline.
      if (doing === 'Getting started' && agent.status !== 'completed') {
        if (card.timelineDoing) doing = card.timelineDoing;
        this._readReadingPaneAgentDoing(sessionId, agent.agentId);
      }
      const task = (agent.description || '').replace(/\s+/g, ' ').trim();
      const lastAt = Number(agent.lastActivityAt) || card.lastAt || card.startedAt;
      if (card.status !== agent.status || card.doing !== doing || card.task !== task || card.lastAt !== lastAt) {
        Object.assign(card, { status: agent.status, doing, task, lastAt });
        changed = true;
      }
    }
    // An agent the page stopped tracking (it forgets finished ones) and that went quiet is done.
    for (const [id, card] of Object.entries(known)) {
      if (card.status !== 'completed' && !this.subagents?.has(id) && Date.now() - (card.lastAt || 0) > AGENT_STALE_MS) {
        card.status = 'completed';
        card.doing = 'Finished';
        changed = true;
      }
    }
    if (Object.keys(known).length && !store[sessionId]) store[sessionId] = known;
    if (changed) this._saveReadingPaneAgentStore();
    return known;
  },

  /**
   * Whether a subagent is this session's: by its Claude conversation id only. The
   * page's parent map is not used, because it files an agent it cannot place under
   * whichever tab was active (a shell tab got another session's helpers).
   */
  _readingPaneAgentBelongs(agent, claudeId) {
    return !!claudeId && agent.sessionId === claudeId;
  },

  /** Word a working agent's latest step from its timeline (at most every 5 s per agent). */
  _readReadingPaneAgentDoing(sessionId, agentId) {
    this._rpAgentDoingReads ??= new Map();
    const last = this._rpAgentDoingReads.get(agentId) || 0;
    if (Date.now() - last < 5000) return;
    this._rpAgentDoingReads.set(agentId, Date.now());
    fetch(`/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(agentId)}/conversation`)
      .then((res) => res.json())
      .then((body) => {
        const steps = (body?.data?.timeline || []).filter((item) => item?.kind === 'step');
        const step = steps[steps.length - 1];
        if (!step) return;
        const doing = step.done
          ? 'Thinking about the next step'
          : this._readingPaneStepWords(step.tool, step.input).now;
        const card = this._readingPaneAgentStore()[sessionId]?.[agentId];
        if (!card || card.timelineDoing === doing) return;
        card.timelineDoing = doing;
        this.renderReadingPaneAgents();
      })
      .catch(() => {});
  },

  /** The name pack chosen on this device (App Settings → Subagent windows). */
  _readingPaneAgentNamePack() {
    const id = this.loadAppSettingsFromStorage?.().conversationAgentNames;
    return typeof id === 'string' && id ? id : 'common';
  },

  /** A first name from the pack, picked from the agent id, never repeated within a session. */
  _pickReadingPaneAgentName(agentId, known, pack) {
    const names = rpAgentNames(pack);
    const taken = new Set(Object.values(known).map((a) => a.name));
    const start = rpAgentHash(agentId) % names.length;
    for (let i = 0; i < names.length; i++) {
      const name = names[(start + i) % names.length];
      if (!taken.has(name)) return name;
    }
    let n = names.length + 1;
    while (taken.has(`${names[start]} ${n}`)) n++;
    return `${names[start]} ${n}`;
  },

  /** Palettes in catalogue order, the main agent's own left out; the next unused one wins. */
  _readingPaneAgentPalettes() {
    const catalog = this._faviconCatalog?.();
    if (!catalog) return [];
    const mine = this._faviconIds?.(this.loadAppSettingsFromStorage?.())?.palette?.id;
    return catalog.palettes.filter((p) => p.id !== mine);
  },

  _pickReadingPaneAgentPalette(known) {
    const palettes = this._readingPaneAgentPalettes();
    if (!palettes.length) return '';
    return palettes[Object.keys(known).length % palettes.length].id;
  },

  /** The cards are opt-in per device (App Settings → Header & Panels → Subagent windows). */
  _readingPaneAgentCardsEnabled() {
    return this.loadAppSettingsFromStorage?.().conversationAgentCards === true;
  },

  /** The cards of a session that are not closed, newest first. */
  _readingPaneAgentsFor(sessionId) {
    if (!sessionId || !this._readingPaneAgentCardsEnabled()) return [];
    const known = this._syncReadingPaneAgents(sessionId);
    return Object.entries(known)
      .filter(([, card]) => !card.dismissed)
      .map(([agentId, card]) => ({ agentId, ...card }))
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  },

  /** How many of the shown session's subagents still work (the activity row counts them). */
  _readingPaneRunningAgents() {
    const sessionId = this.activeSessionId;
    const claudeId = this.sessions?.get(sessionId)?.claudeSessionId;
    let n = 0;
    for (const agent of this.subagents?.values() || []) {
      if (this._readingPaneAgentBelongs(agent, claudeId) && agent.status !== 'completed') n++;
    }
    return n;
  },

  /** Close one card (or every finished one); a closed agent's card never comes back. */
  dismissReadingPaneAgents(agentIds) {
    const known = this._readingPaneAgentStore()[this.activeSessionId];
    if (!known) return;
    for (const id of agentIds) if (known[id]) known[id].dismissed = true;
    this._saveReadingPaneAgentStore();
    if (agentIds.includes(this._readingPaneAgentView)) this.showReadingPaneMain();
    this.renderReadingPaneAgents();
  },

  // ── Avatars ─────────────────────────────────────────────────────────────

  /** The install's tab icon, in the main agent's colours or in a subagent's palette. */
  _readingPaneAvatar(paletteId, name) {
    const avatar = document.createElement('span');
    avatar.className = 'rp-agent-avatar';
    const catalog = this._faviconCatalog?.();
    const ids = catalog ? this._faviconIds?.(this.loadAppSettingsFromStorage?.()) : null;
    const palette = paletteId ? catalog?.palettes.find((p) => p.id === paletteId) : ids?.palette;
    if (ids?.icon && palette) {
      const img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.src = this._faviconDataUrl(ids.icon, palette);
      avatar.appendChild(img);
    } else {
      avatar.classList.add('rp-agent-avatar--letter');
      avatar.textContent = (name || '?').slice(0, 1).toUpperCase();
      avatar.style.setProperty('--rp-avatar-hue', String(rpAgentHash(name || '') % 360));
    }
    return avatar;
  },

  // ── Drawing the cards ───────────────────────────────────────────────────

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
    const reel = document.createElement('div');
    reel.className = 'rp-agents-reel';
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'rp-agents-clear';
    clear.hidden = true;
    reel.appendChild(clear);
    right.appendChild(reel);
    host.append(left, right);
    head.after(host);
    host.addEventListener('click', (e) => {
      if (this._rpAgentDragged) return;
      if (e.target.closest?.('.rp-agents-clear')) {
        const done = this._readingPaneAgentsFor(this.activeSessionId).filter((a) => a.status === 'completed');
        this.dismissReadingPaneAgents(done.map((a) => a.agentId));
        return;
      }
      const close = e.target.closest?.('.rp-agent-close');
      if (close) {
        e.stopPropagation();
        this.dismissReadingPaneAgents([close.closest('.rp-agent-card').dataset.agent]);
        return;
      }
      const card = e.target.closest?.('.rp-agent-card');
      if (!card || card.getAttribute('aria-disabled') === 'true') return;
      if (card.dataset.agent) this.showReadingPaneAgent(card.dataset.agent);
      else this.showReadingPaneMain();
    });
    host.addEventListener('keydown', (e) => {
      if ((e.key !== 'Enter' && e.key !== ' ') || !e.target.classList?.contains('rp-agent-card')) return;
      e.preventDefault();
      e.target.click();
    });
    for (const el of [host, reel]) {
      el.addEventListener('scroll', () => this._paintReadingPaneReel(), { passive: true });
      this._bindReadingPaneReelDrag(el);
    }
    window.addEventListener('resize', () => this._paintReadingPaneReel(), { passive: true });
    return host;
  },

  _drawReadingPaneAgents() {
    const host = this._readingPaneAgentsHost();
    if (!host) return;
    const sessionId = this.activeSessionId;
    const agents = this._readingPaneVisible() ? this._readingPaneAgentsFor(sessionId) : [];
    if (this._readingPaneAgentView && !agents.some((a) => a.agentId === this._readingPaneAgentView)) {
      this.showReadingPaneMain();
    }
    const pane = document.getElementById('readingPane');
    pane?.classList.toggle('reading-pane--agents', agents.length > 0);
    const left = host.querySelector('.rp-agents-rail--left');
    const reel = host.querySelector('.rp-agents-reel');
    const wanted = new Set(agents.length ? ['main', ...agents.map((a) => a.agentId)] : []);

    for (const card of host.querySelectorAll('.rp-agent-card:not(.rp-agent-card--leaving)')) {
      if (!wanted.has(card.dataset.agent || 'main')) {
        card.classList.add('rp-agent-card--leaving');
        setTimeout(() => {
          card.remove();
          this._paintReadingPaneReel();
        }, AGENT_CARD_LEAVE_MS);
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

    const session = this.sessions?.get(sessionId);
    const main = this._readingPaneAgentCard(host, 'main', () => this._readingPaneAvatar('', 'main'));
    if (main.parentElement !== left) left.appendChild(main);
    this._fillReadingPaneMainCard(main, session);
    // Newest first: each card goes right after the one above it, so the order holds
    // without re-inserting (which would replay the entrance) unless it moved.
    let previous = null;
    for (const agent of agents) {
      const card = this._readingPaneAgentCard(host, agent.agentId, () =>
        this._readingPaneAvatar(agent.palette, agent.name)
      );
      const anchor = previous ? previous.nextElementSibling : reel.firstElementChild;
      if (card !== anchor) reel.insertBefore(card, anchor);
      this._fillReadingPaneAgentCard(card, agent);
      previous = card;
    }
    const clear = reel.querySelector('.rp-agents-clear');
    const finished = agents.filter((a) => a.status === 'completed').length;
    clear.hidden = finished < 2;
    clear.textContent = this._rpT('Clear finished ({count})', { count: finished });
    reel.appendChild(clear);
    this._paintReadingPaneReel();
    this._followReadingPaneAgent();
    this._startReadingPaneAgentsClock();
  },

  _readingPaneAgentCard(host, key, avatar) {
    let card = [...host.querySelectorAll('.rp-agent-card:not(.rp-agent-card--leaving)')].find(
      (c) => (c.dataset.agent || 'main') === key
    );
    if (card) return card;
    card = document.createElement('div');
    card.className = 'rp-agent-card rp-agent-card--entering';
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    if (key === 'main') card.classList.add('rp-agent-card--main');
    else card.dataset.agent = key;
    const text = document.createElement('span');
    text.className = 'rp-agent-body';
    const top = document.createElement('span');
    top.className = 'rp-agent-top';
    const name = document.createElement('span');
    name.className = 'rp-agent-name';
    const dot = document.createElement('span');
    dot.className = 'rp-agent-dot';
    top.append(name, dot);
    const doing = document.createElement('span');
    doing.className = 'rp-agent-doing';
    const task = document.createElement('span');
    task.className = 'rp-agent-task';
    text.append(top, doing, task);
    card.append(avatar(), text);
    if (key !== 'main') {
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'rp-agent-close';
      close.setAttribute('aria-label', this._rpT('Remove this finished helper from the list'));
      close.title = this._rpT('Remove from the list (the helper already finished)');
      close.textContent = '×';
      card.appendChild(close);
    }
    card.addEventListener('animationend', () => card.classList.remove('rp-agent-card--entering'), { once: true });
    return card;
  },

  _fillReadingPaneMainCard(card, session) {
    const viewing = !!this._readingPaneAgentView;
    const busy = session?.status === 'busy';
    card.dataset.state = busy ? 'working' : 'idle';
    card.classList.toggle('rp-agent-card--current', !viewing);
    card.setAttribute('aria-disabled', String(!viewing));
    card.title = this._rpT(viewing ? 'Back to the main conversation' : 'The main conversation (shown)');
    card.querySelector('.rp-agent-name').textContent = this._rpT('You');
    card.querySelector('.rp-agent-doing').textContent = this._rpT(busy ? 'Working on it' : 'Waiting for your reply');
    card.querySelector('.rp-agent-task').textContent = viewing
      ? `← ${this._rpT('Back to the conversation')}`
      : this._rpT('Main conversation');
  },

  _fillReadingPaneAgentCard(card, agent) {
    const state = agent.status === 'completed' ? 'done' : agent.status === 'idle' ? 'idle' : 'working';
    const viewing = this._readingPaneAgentView === agent.agentId;
    card.dataset.state = state;
    card.classList.toggle('rp-agent-card--current', viewing);
    card.setAttribute('aria-disabled', String(viewing));
    card.setAttribute('aria-pressed', String(viewing));
    card.title = viewing
      ? this._rpT('{name} (shown)', { name: agent.name })
      : agent.task
        ? this._rpT('See what {name} is doing: {task}', { name: agent.name, task: agent.task })
        : this._rpT('See what {name} is doing', { name: agent.name });
    card.querySelector('.rp-agent-name').textContent = agent.name;
    card.querySelector('.rp-agent-doing').textContent = this._rpStepT(
      agent.doing || (state === 'done' ? 'Finished' : 'Working')
    );
    card.querySelector('.rp-agent-task').textContent = agent.task || '';
  },

  /** Re-check the cards every 30 s while any is shown, so a quiet remembered agent reads finished. */
  _startReadingPaneAgentsClock() {
    if (this._readingPaneAgentsClock) return;
    this._readingPaneAgentsClock = setInterval(() => this.renderReadingPaneAgents(), 30000);
  },

  _stopReadingPaneAgentsClock() {
    clearInterval(this._readingPaneAgentsClock);
    this._readingPaneAgentsClock = null;
  },

  // ── The reel: drag to scroll, depth near the edges ──────────────────────

  /** The element that scrolls: the right rail's reel on a wide pane, the whole strip on a narrow one. */
  _readingPaneReelScroller() {
    const host = document.getElementById('readingPaneAgents');
    const reel = host?.querySelector('.rp-agents-reel');
    if (!host || !reel) return null;
    return getComputedStyle(host).position === 'absolute' ? reel : host;
  },

  _paintReadingPaneReel() {
    if (this._rpReelFrame) return;
    this._rpReelFrame = requestAnimationFrame(() => {
      this._rpReelFrame = null;
      const scroller = this._readingPaneReelScroller();
      if (!scroller) return;
      const vertical = scroller.classList.contains('rp-agents-reel');
      const size = vertical ? scroller.clientHeight : scroller.clientWidth;
      const full = vertical ? scroller.scrollHeight : scroller.scrollWidth;
      const pos = vertical ? scroller.scrollTop : scroller.scrollLeft;
      const overflow = full - size > 2;
      scroller.classList.toggle('rp-reel--more-before', overflow && pos > 2);
      scroller.classList.toggle('rp-reel--more-after', overflow && pos < full - size - 2);
      const box = scroller.getBoundingClientRect();
      const edge = Math.min(140, size / 3);
      for (const card of scroller.querySelectorAll('.rp-agent-card')) {
        if (!overflow) {
          card.style.removeProperty('--rp-scale');
          card.style.removeProperty('--rp-tilt');
          card.style.removeProperty('--rp-fade');
          continue;
        }
        const r = card.getBoundingClientRect();
        const centre = vertical ? r.top + r.height / 2 - box.top : r.left + r.width / 2 - box.left;
        const before = Math.max(0, Math.min(1, (edge - centre) / edge));
        const after = Math.max(0, Math.min(1, (centre - (size - edge)) / edge));
        const t = Math.max(before, after);
        const sign = before > after ? 1 : -1;
        card.style.setProperty('--rp-scale', (1 - 0.1 * t).toFixed(3));
        card.style.setProperty('--rp-tilt', `${(sign * 22 * t).toFixed(1)}deg`);
        card.style.setProperty('--rp-fade', (1 - 0.6 * t).toFixed(3));
      }
    });
  },

  /** Drag with the mouse to scroll, with momentum (touch scrolls natively). */
  _bindReadingPaneReelDrag(el) {
    let drag = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0 || this._readingPaneReelScroller() !== el) return;
      if (e.target.closest?.('.rp-agent-close, .rp-agents-clear')) return;
      cancelAnimationFrame(this._rpReelGlide);
      const vertical = el.classList.contains('rp-agents-reel');
      drag = { vertical, start: vertical ? e.clientY : e.clientX, last: 0, t: performance.now(), v: 0, moved: false };
      drag.origin = vertical ? el.scrollTop : el.scrollLeft;
      this._rpAgentDragged = false;
    });
    window.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const at = drag.vertical ? e.clientY : e.clientX;
      const delta = at - drag.start;
      if (!drag.moved && Math.abs(delta) < 5) return;
      if (!drag.moved) {
        drag.moved = true;
        el.classList.add('rp-reel--dragging');
      }
      const now = performance.now();
      drag.v = ((drag.last - delta) / Math.max(1, now - drag.t)) * 16;
      drag.last = delta;
      drag.t = now;
      if (drag.vertical) el.scrollTop = drag.origin - delta;
      else el.scrollLeft = drag.origin - delta;
    });
    window.addEventListener('pointerup', () => {
      if (!drag) return;
      const { moved, vertical } = drag;
      let v = drag.v;
      drag = null;
      el.classList.remove('rp-reel--dragging');
      if (!moved) return;
      // The click that ends a drag is not a click on a card.
      this._rpAgentDragged = true;
      setTimeout(() => (this._rpAgentDragged = false), 0);
      const glide = () => {
        v *= 0.94;
        if (Math.abs(v) < 0.4) return;
        if (vertical) el.scrollTop += v;
        else el.scrollLeft += v;
        this._rpReelGlide = requestAnimationFrame(glide);
      };
      this._rpReelGlide = requestAnimationFrame(glide);
    });
  },

  // ── One subagent shown in the view ──────────────────────────────────────

  /** Show one subagent's conversation and steps in the view, read only. */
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

  /** A shown subagent that just did something is re-read at once (throttled), not at the next poll. */
  _followReadingPaneAgent() {
    const id = this._readingPaneAgentView;
    const agent = id ? this.subagents?.get(id) : null;
    const tick = agent ? `${agent.lastActivityAt}:${agent.toolCallCount}:${agent.status}` : '';
    if (!tick || tick === this._rpAgentViewTick) return;
    this._rpAgentViewTick = tick;
    clearTimeout(this._rpAgentFollowTimer);
    this._rpAgentFollowTimer = setTimeout(() => this._loadReadingPane(), 600);
  },

  _readingPaneAgentCardFor(agentId) {
    const card = this._readingPaneAgentStore()[this.activeSessionId]?.[agentId];
    return card ? { agentId, ...card } : null;
  },

  /** The composer, the title and the cards follow which conversation is shown. */
  _applyReadingPaneAgentMode() {
    const agentId = this._readingPaneAgentView;
    const pane = document.getElementById('readingPane');
    pane?.classList.toggle('reading-pane--agent-view', !!agentId);
    const agent = agentId ? this._readingPaneAgentCardFor(agentId) : null;
    const title = pane?.querySelector('.reading-pane-title');
    if (title)
      title.textContent = agent ? `${agent.name}${agent.task ? ' · ' + agent.task : ''}` : this._rpT('Conversation');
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
        back.textContent = this._rpT('Back to the conversation');
        back.addEventListener('click', () => this.showReadingPaneMain());
        banner.append(text, back);
        composer.prepend(banner);
      }
      const text = banner.querySelector('.rp-agent-banner-text');
      text.textContent = this._rpT('You are watching {name} · read only', {
        name: agent?.name || this._rpT('a helper'),
      });
      text.title = this._rpT('A subagent takes no input: only the main agent talks to it.');
    } else {
      banner?.remove();
    }
    const input = document.getElementById('readingPaneInput');
    if (input) input.disabled = !!agentId;
    this._readingPaneAgentLive?.remove();
    this._rpAgentLiveOpen = false;
    this.renderReadingPaneAgents();
  },

  /** Read the shown subagent's timeline (called by _loadReadingPane). */
  async _loadReadingPaneAgent(sessionId, agentId) {
    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(agentId)}/conversation`
      );
      const body = await res.json();
      if (sessionId !== this.activeSessionId || agentId !== this._readingPaneAgentView) return;
      const timeline = body?.success && Array.isArray(body.data?.timeline) ? body.data.timeline : [];
      const status = this.subagents?.get(agentId)?.status || body?.data?.status || 'completed';
      // Steps go through the message list as their own role; their "text" is only
      // what tells one state of a step from the next, for the redraw check.
      const items = [];
      for (const item of timeline.slice(-READING_PANE_MAX_MESSAGES * 2)) {
        if (item?.kind === 'step') {
          items.push({ role: 'step', step: item, text: `${item.id}:${item.done}:${item.error}:${item.output.length}` });
        } else if (item?.kind === 'message' && typeof item.text === 'string' && item.text.trim()) {
          items.push({ role: item.role === 'user' ? 'user' : 'assistant', text: item.text });
        }
      }
      if (!body?.success && !items.length) {
        items.push({ role: 'assistant', text: this._rpT('This helper’s conversation is no longer available.') });
      }
      this._renderReadingPane(`${sessionId}#${agentId}`, items, [], { agentView: true });
      this._updateReadingPaneAgentLive(timeline, status);
    } catch (err) {
      console.warn('[ReadingPane] subagent read failed:', err);
    }
  },

  /** One step of a subagent: a quiet line that opens to show what it printed. */
  _buildReadingPaneAgentStep(step) {
    const words = this._readingPaneStepWords(step.tool, step.input || {});
    const row = document.createElement('details');
    row.className = 'rp-step';
    row.dataset.state = step.error ? 'error' : step.done ? 'done' : 'running';
    if (this._rpAgentOpenSteps?.has(step.id)) row.open = true;
    row.addEventListener('toggle', () => {
      this._rpAgentOpenSteps ??= new Set();
      if (row.open) this._rpAgentOpenSteps.add(step.id);
      else this._rpAgentOpenSteps.delete(step.id);
    });
    const summary = document.createElement('summary');
    const mark = document.createElement('span');
    mark.className = 'rp-step-mark';
    mark.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'rp-step-label';
    label.textContent = this._rpStepT(step.done ? words.past : `${words.now}…`);
    summary.append(mark, label);
    if (words.detail) {
      const detail = document.createElement('span');
      detail.className = 'rp-step-detail';
      detail.textContent = words.detail;
      summary.appendChild(detail);
    }
    row.appendChild(summary);
    const shown = [step.input?.command ? `$ ${step.input.command}` : '', step.output || ''].filter(Boolean).join('\n');
    if (shown) {
      const pre = document.createElement('pre');
      pre.className = 'rp-step-output';
      pre.textContent = shown;
      row.appendChild(pre);
    } else {
      row.classList.add('rp-step--bare');
    }
    return row;
  },

  /** The subagent's own activity row, shaped like the main conversation's. */
  _readingPaneAgentLiveElement() {
    if (this._readingPaneAgentLive) return this._readingPaneAgentLive;
    const wrap = document.createElement('div');
    wrap.className = 'rp-live rp-live--agent';
    wrap.hidden = true;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'rp-activity';
    row.dataset.state = 'working';
    row.setAttribute('aria-expanded', 'false');
    row.title = this._rpT('Show the step under way');
    const dot = document.createElement('span');
    dot.className = 'rp-activity-dot';
    const text = document.createElement('span');
    text.className = 'rp-activity-text';
    const chevron = document.createElement('span');
    chevron.className = 'rp-activity-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    row.append(dot, text, chevron);
    const card = document.createElement('div');
    card.className = 'rp-live-card';
    card.hidden = true;
    const screen = document.createElement('pre');
    screen.className = 'rp-live-screen';
    card.appendChild(screen);
    row.addEventListener('click', () => {
      this._rpAgentLiveOpen = !this._rpAgentLiveOpen;
      card.hidden = !this._rpAgentLiveOpen;
      row.setAttribute('aria-expanded', String(this._rpAgentLiveOpen));
    });
    wrap.append(row, card);
    this._readingPaneAgentLive = wrap;
    return wrap;
  },

  _updateReadingPaneAgentLive(timeline, status) {
    const live = this._readingPaneAgentLiveElement();
    const steps = timeline.filter((item) => item?.kind === 'step');
    const current = steps.length && !steps[steps.length - 1].done ? steps[steps.length - 1] : null;
    const working = status !== 'completed' && status !== 'idle';
    live.hidden = !working;
    if (!working) return;
    const words = current ? this._readingPaneStepWords(current.tool, current.input || {}) : null;
    live.querySelector('.rp-activity-text').textContent = words
      ? this._rpStepT(`${words.now}…`)
      : this._rpT('Thinking…');
    const last = current || steps[steps.length - 1];
    const lines = [];
    if (last?.input?.command) lines.push(`$ ${last.input.command}`);
    else if (last) {
      const w = this._readingPaneStepWords(last.tool, last.input || {});
      lines.push(w.detail || this._rpStepT(w.now));
    }
    if (last?.output) lines.push(last.output);
    live.querySelector('.rp-live-screen').textContent = lines.join('\n') || this._rpT('Thinking…');
    live.querySelector('.rp-live-card').hidden = !this._rpAgentLiveOpen;
    live.querySelector('.rp-activity').setAttribute('aria-expanded', String(!!this._rpAgentLiveOpen));
  },
});
