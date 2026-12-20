import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

/** Exercise the real event handlers and conversation sender without a server or socket. */
function makeApp() {
  const input = { value: 'Fictional prompt', dispatchEvent: vi.fn() };
  const document = {
    visibilityState: 'visible',
    addEventListener: vi.fn(), querySelector: () => null,
    getElementById: (id: string) => id === 'readingPaneInput' ? input : id === 'readingPaneFooter' ? {} : null,
  };
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));
  const context = vm.createContext({
    console: { ...console, log: vi.fn(), warn: vi.fn(), error: vi.fn() },
    performance, document, fetch, Event, setTimeout, clearTimeout,
    setInterval: vi.fn(), clearInterval: vi.fn(), requestAnimationFrame: vi.fn(),
    HTMLCanvasElement: class {}, WebSocket: { OPEN: 1 },
    localStorage: { length: 0, key: vi.fn(), getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
    window: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
    MobileDetection: { isTouchDevice: () => false },
  });
  const root = resolve(import.meta.dirname, '../src/web/public');
  for (const file of ['constants.js', 'app.js', 'mobile-overview.js', 'home-sessions.js', 'reading-pane.js']) {
    vm.runInContext(readFileSync(resolve(root, file), 'utf8'), context, { filename: file });
  }
  const app = vm.runInContext('Object.create(CodemanApp.prototype)', context);
  const session = { id: 's', name: 'Fictional task', mode: 'claude', workingDir: '/fictional', status: 'busy', isWorking: true };
  Object.assign(app, {
    sessions: new Map([['s', session]]), sessionOrder: ['s'], cases: [], activeSessionId: 's',
    pendingHooks: new Map(), tabAlerts: new Map(), idleTimers: new Map(), respawnStatus: { s: { enabled: true } },
    renderSessionTabs: vi.fn(), sendPendingCtrlL: vi.fn(), _updateLocalEchoState: vi.fn(),
    onReadingPaneSessionEvent: vi.fn(), onChatViewTurnEvent: vi.fn(),
    _terminalScreenLines: () => [], _renderReadingPaneAttachments: vi.fn(), _saveReadingPaneDraft: vi.fn(),
    _addReadingPaneOutgoing: vi.fn(() => ({})), _scrollReadingPaneToBottom: vi.fn(),
    _scheduleReadingPaneLoad: vi.fn(), _scheduleReadingPaneChrome: vi.fn(),
    getSessionName: (s: { name: string }) => s.name,
  });
  return { app, session, fetch, input };
}

describe('shared session activity state', () => {
  it('clears every foreground working indicator on idle without requiring a full-state update', () => {
    const { app, session } = makeApp();
    app._onSessionIdle({ id: 's' });
    expect(session.status).toBe('idle');
    expect(session.isWorking).toBe(false);
    expect(app._tabShowsWork(session)).toBe(false);
    expect(app.buildHomeSessionRows()[0].state).toBe('idle');
    expect(app.buildMobileOverviewModel({ sessions: app.sessions }).current[0].state).toBe('idle');
  });

  it('sets the working flag when a new turn starts and clears it when the session exits', () => {
    const { app, session } = makeApp();
    session.isWorking = false;
    session.status = 'idle';
    app._onSessionWorking({ id: 's' });
    expect(session.isWorking).toBe(true);
    expect(app._tabShowsWork(session)).toBe(true);
    app._onSessionExit({ id: 's', code: 0 });
    expect(session.isWorking).toBe(false);
    expect(app._tabShowsWork(session)).toBe(false);
  });

  it('keeps genuine background work visible after a foreground turn ends', () => {
    const { app, session } = makeApp();
    Object.assign(session, { taskStats: { running: 1 } });
    app._onSessionIdle({ id: 's' });
    expect(session.isWorking).toBe(false);
    expect(app._tabShowsWork(session)).toBe(true);
    expect(app.buildHomeSessionRows()[0].state).toBe('working');
  });
});

describe('conversation activity reconciliation', () => {
  it('does not resurrect a finished turn when its HTTP acknowledgement arrives after the idle event', async () => {
    const { app, session, fetch } = makeApp();
    fetch.mockResolvedValue({ ok: true, json: async () => {
      app._onSessionIdle({ id: 's' });
      return { success: true };
    } });
    await app.sendReadingPanePrompt();
    expect(session.status).toBe('idle');
    expect(session.isWorking).toBe(false);
    expect(app._tabShowsWork(session)).toBe(false);
    expect(app.buildHomeSessionRows()[0].state).toBe('idle');
  });

  it('does not infer a new turn from accepting input that may be queued or a slash command', async () => {
    const { app, session, input } = makeApp();
    input.value = '/help';
    session.status = 'idle';
    session.isWorking = false;
    await app.sendReadingPanePrompt();
    expect(session.status).toBe('idle');
    app._onSessionWorking({ id: 's' });
    expect(session.status).toBe('busy');
  });

  it.each([
    ['idle', false, true],
    ['busy', true, false],
  ])('uses the server activity state %s while the covered terminal still contains an old working row', (status, working, hidden) => {
    const { app, session } = makeApp();
    Object.assign(session, { status, isWorking: working });
    const row = { dataset: {}, setAttribute: vi.fn() };
    const label = { textContent: '' };
    const live = { hidden: false, querySelector: (selector: string) => {
      if (selector === '.rp-activity') return row;
      if (selector === '.rp-activity-text') return label;
      return { hidden: false };
    } };
    app._readingPaneLiveElement = () => live;
    app._readingPaneWaiting = () => false;
    app._renderReadingPaneModel = vi.fn();
    app._readTerminalChrome = () => ({ working: '✻ Thinking… (10s)', footer: [], tasks: [], screen: [], screenRows: [], composer: false });
    app._renderReadingPaneChrome();
    expect(live.hidden).toBe(hidden);
    expect(row.dataset).toMatchObject({ state: hidden ? 'idle' : 'working' });
  });
});
