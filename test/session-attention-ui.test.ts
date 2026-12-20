import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

/** Load the shipped app without its constructor; no server or socket is involved. */
function makeApp() {
  const document = {
    visibilityState: 'visible',
    hasFocus: vi.fn(() => true),
    addEventListener: vi.fn(),
    getElementById: () => null,
    querySelector: () => null,
  };
  const context = vm.createContext({
    console: { ...console, log: vi.fn(), warn: vi.fn(), error: vi.fn() },
    performance, document, setTimeout, clearTimeout,
    setInterval: vi.fn(), clearInterval: vi.fn(), requestAnimationFrame: vi.fn(),
    HTMLCanvasElement: class {}, WebSocket: { OPEN: 1 }, fetch: vi.fn(),
    localStorage: { length: 0, key: vi.fn(), getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
    window: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
    MobileDetection: { isTouchDevice: () => false },
  });
  const root = resolve(import.meta.dirname, '../src/web/public');
  for (const file of ['constants.js', 'app.js', 'mobile-overview.js', 'home-sessions.js']) {
    vm.runInContext(readFileSync(resolve(root, file), 'utf8'), context, { filename: file });
  }
  const app = vm.runInContext('Object.create(CodemanApp.prototype)', context);
  Object.assign(app, {
    sessions: new Map(), sessionOrder: [], pendingHooks: new Map(), cases: [],
    renderSessionTabs: vi.fn(), loadAppSettingsFromStorage: () => ({}),
    getSessionName: (s: { name: string }) => s.name,
    updateCost: vi.fn(), updateSubagentParentNames: vi.fn(),
    _retireUrlSession: vi.fn(), _endSessionSwitchMask: vi.fn(),
    terminal: { clear: vi.fn() }, showWelcome: vi.fn(), renderRalphStatePanel: vi.fn(),
  });
  return { app, document };
}

const notice = (id: string, kind = 'complete', createdAt = 1_000) => ({ id, kind, createdAt });
const response = (attention: unknown = null) => ({
  ok: true,
  json: async () => ({ success: true, data: { acknowledged: true, attention } }),
});

describe('unread session notices in the shipped interface', () => {
  it('hoists unread events by severity and newest-first on both home screens, then restores the normal order', () => {
    const { app } = makeApp();
    const rows = [
      { id: 'working', name: 'Working', status: 'busy' },
      { id: 'done', name: 'Done', attention: notice('1') },
      { id: 'limit', name: 'Limit', attention: notice('2', 'limit') },
      { id: 'old-error', name: 'Old error', attention: notice('3', 'api') },
      { id: 'new-error', name: 'New error', attention: notice('4', 'unavailable', 2_000) },
    ].map((row) => ({ status: 'idle', mode: 'codex', workingDir: '/fictional', ...row }));
    app.sessions = new Map(rows.map((row) => [row.id, row]));
    app.sessionOrder = rows.map((row) => row.id);
    expect(app.buildHomeSessionRows().map((row: { id: string }) => row.id)).toEqual([
      'new-error', 'old-error', 'limit', 'done', 'working',
    ]);
    const mobile = app.buildMobileOverviewModel({ sessions: app.sessions, sessionOrder: app.sessionOrder });
    expect(mobile.current.map((row: { id: string }) => row.id)).toEqual([
      'new-error', 'old-error', 'limit', 'done', 'working',
    ]);
    expect(mobile.needsYou).toHaveLength(0);
    app.sessions.get('new-error').attention = null;
    expect(app.buildHomeSessionRows().map((row: { id: string }) => row.id)).toEqual([
      'old-error', 'limit', 'done', 'working', 'new-error',
    ]);
  });

  it('acknowledges a human opening the active session even without an idle hook, while auto-restore leaves it unread', async () => {
    const { app } = makeApp();
    app.sessions.set('s', { attention: notice('first') });
    app.activeSessionId = 's';
    app.detachedSessions = new Set();
    app.isSoloWindow = true;
    app._apiPost = vi.fn(async () => response());
    await app.selectSession('s', { auto: true });
    expect(app._apiPost).not.toHaveBeenCalled();
    await app.selectSession('s');
    await vi.waitFor(() => expect(app.sessions.get('s').attention).toBeNull());
    expect(app._apiPost).toHaveBeenCalledExactlyOnceWith('/api/sessions/s/attention/acknowledge', { noticeId: 'first' });
  });

  it('keeps notices when hidden or offline and leaves unanswered permission hooks intact', async () => {
    const { app, document } = makeApp();
    app.sessions.set('s', { attention: notice('first') });
    app.pendingHooks.set('s', new Set(['permission_prompt']));
    app._apiPost = vi.fn(async () => { throw new Error('offline'); });
    document.visibilityState = 'hidden';
    await app.markSessionAttentionSeen('s');
    expect(app._apiPost).not.toHaveBeenCalled();
    document.visibilityState = 'visible';
    await app.markSessionAttentionSeen('s');
    expect(app.sessions.get('s').attention.id).toBe('first');
    app._apiPost.mockResolvedValue(response());
    await app.markSessionAttentionSeen('s');
    expect(app.sessions.get('s').attention).toBeNull();
    expect(app.pendingHooks.get('s').has('permission_prompt')).toBe(true);
  });

  it.each(['complete', 'limit', 'auth', 'unavailable', 'api', 'session'])(
    'acknowledges incoming %s notices immediately for the session in view',
    async (kind) => {
      const { app } = makeApp();
      app.activeSessionId = 's';
      app._apiPost = vi.fn(async () => response());
      app._onSessionUpdated({ id: 's', attention: notice('first', kind) });
      expect(app._sessionAttentionForDisplay('s')).toBeNull();
      expect(app._apiPost).toHaveBeenCalledExactlyOnceWith('/api/sessions/s/attention/acknowledge', { noticeId: 'first' });
      await vi.waitFor(() => expect(app.sessions.get('s').attention).toBeNull());
    }
  );

  it('retains notices on another session, behind a web tab or when the window is out of focus', async () => {
    const { app, document } = makeApp();
    app.activeSessionId = 's';
    app._apiPost = vi.fn(async () => response());
    app._onSessionUpdated({ id: 'other', attention: notice('other') });
    app.activeWebviewId = 'dashboard';
    app._onSessionUpdated({ id: 's', attention: notice('web') });
    app.activeWebviewId = null;
    document.hasFocus.mockReturnValue(false);
    app._onSessionUpdated({ id: 's', attention: notice('blur') });
    expect(app._sessionAttentionForDisplay('s').id).toBe('blur');
    expect(app._sessionAttentionForDisplay('other').id).toBe('other');
    expect(app._apiPost).not.toHaveBeenCalled();
    document.hasFocus.mockReturnValue(true);
    app._syncViewedSessionAttention();
    await vi.waitFor(() => expect(app.sessions.get('s').attention).toBeNull());
    expect(app._apiPost).toHaveBeenCalledExactlyOnceWith('/api/sessions/s/attention/acknowledge', { noticeId: 'blur' });
  });

  it('keeps a viewed notice off Home before acknowledgement and after an old update, while keeping a newer one', async () => {
    const { app } = makeApp();
    const row = { id: 's', name: 'Session', status: 'idle', mode: 'codex', workingDir: '/fictional' };
    app.activeSessionId = row.id;
    app.sessionOrder = [row.id];
    let finish!: (value: unknown) => void;
    app._apiPost = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    app._onSessionUpdated({ ...row, attention: notice('seen') });
    app.goHome();
    const desktop = () => app.buildHomeSessionRows()[0];
    const phone = () => app.buildMobileOverviewModel({
      sessions: app.sessions,
      attentionFor: (id: string) => app._sessionAttentionForDisplay(id),
    }).current[0];
    expect(desktop()).toMatchObject({ pill: 'idle', attention: null });
    expect(phone()).toMatchObject({ pill: 'idle', attention: null });
    expect(app._apiPost).toHaveBeenCalledTimes(1);
    finish(response());
    await vi.waitFor(() => expect(app.sessions.get(row.id).attention).toBeNull());

    app._onSessionUpdated({ ...row, attention: notice('seen') });
    expect(desktop().attention).toBeNull();
    expect(phone().attention).toBeNull();
    app._onSessionUpdated({ ...row, attention: notice('newer', 'api') });
    expect(desktop().attention.id).toBe('newer');
    expect(phone().attention.id).toBe('newer');
    expect(app._apiPost).toHaveBeenCalledTimes(1);
  });

  it('marks the displayed notice as seen when Home takes focus and the server is unavailable', async () => {
    const { app, document } = makeApp();
    app.sessions.set('s', { id: 's', attention: notice('seen') });
    app.activeSessionId = 's';
    document.hasFocus.mockReturnValue(false);
    app._apiPost = vi.fn(async () => null);
    app.goHome();
    expect(app._sessionAttentionForDisplay('s')).toBeNull();
    expect(app._apiPost).toHaveBeenCalledExactlyOnceWith('/api/sessions/s/attention/acknowledge', { noticeId: 'seen' });
    await Promise.resolve();
    expect(app._sessionAttentionForDisplay('s')).toBeNull();
  });

  it('does not erase a newer SSE event when an old acknowledgement finishes', async () => {
    const { app } = makeApp();
    app.sessions.set('s', { attention: notice('first') });
    let finish!: (value: unknown) => void;
    app._apiPost = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const ack = app.markSessionAttentionSeen('s');
    app.sessions.get('s').attention = notice('newer', 'api');
    finish(response());
    await ack;
    expect(app.sessions.get('s').attention.id).toBe('newer');
    expect(app.renderSessionTabs).not.toHaveBeenCalled();
  });
});
