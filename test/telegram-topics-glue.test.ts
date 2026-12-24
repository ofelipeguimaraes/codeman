// @vitest-environment node
/**
 * The lines in WebServer that make the Telegram topics exist: tab events, dialogs, a real delete (never
 * a detach), and the close that a deleted topic asks for. A real WebServer, never started.
 */
import { expect, it, vi } from 'vitest';
import { setLatestPlanUsage } from '../src/web/plan-usage-latest.js';
import { WebServer } from '../src/web/server.js';

function server() {
  const s = new WebServer(0, false, true, '127.0.0.1', 'box') as any;
  const deps = s.telegramTopics.deps;
  s.pushStore = { getAll: () => [], dispose: () => undefined };
  s.telegramTopics = {
    sessionSeen: vi.fn(async () => undefined),
    sessionDeleted: vi.fn(async () => undefined),
    notifyDialog: vi.fn(async () => undefined),
  };
  return { s, deps, topics: s.telegramTopics };
}

it('follows created and updated tabs, and marks spawned ones', () => {
  const { s, topics } = server();
  s.sessions.set('a', { id: 'a', name: 'w1', parentSessionId: 'p' });
  s.bridgeSessionEvent('session:created', { id: 'a', name: 'w1' });
  s.bridgeSessionEvent('session:updated', { id: 'a', name: 'w1' });
  s.bridgeSessionEvent('session:updated', { id: 'unknown', name: 'x' });
  expect(topics.sessionSeen.mock.calls).toEqual([
    [{ id: 'a', name: 'w1', spawned: true }, true],
    [{ id: 'a', name: 'w1', spawned: true }, false],
  ]);
});

it('sends dialogs, and leaves a finished turn to the confirmed alert', async () => {
  const { s, topics } = server();
  s.sessions.set('a', { id: 'a', name: 'w1', mode: 'claude', textOutput: 'Which?' });
  await s.sendPushNotifications('hook:idle_prompt', { sessionId: 'a', sessionName: 'w1' });
  await s.sendPushNotifications('hook:stop', { sessionId: 'a', sessionName: 'w1' });
  expect(topics.notifyDialog).not.toHaveBeenCalled();
  await s.sendPushNotifications('hook:permission_prompt', { sessionId: 'a', sessionName: 'w1' });
  expect(topics.notifyDialog).toHaveBeenCalledOnce();
  expect(topics.notifyDialog.mock.calls[0][1]()).toBe('Which?');
});

it('deletes the topic on a real close only, and a deleted topic closes like the tab does', async () => {
  const { s, deps, topics } = server();
  await s.cleanupSession('gone', false);
  expect(topics.sessionDeleted).not.toHaveBeenCalled();
  await deps.closeSession('gone');
  expect(topics.sessionDeleted).toHaveBeenCalledWith('gone', undefined);
});

it('keeps what it takes to reopen a used session, and opens its conversation again', async () => {
  const { s, deps } = server();
  const session = { id: 'a', name: 'w1-app', mode: 'claude', workingDir: '/x/app', lastSubmitAt: 1, claudeSessionId: 'c1' };
  expect(s.closedForTelegram(session)).toMatchObject({ id: 'a', dir: '/x/app', conversation: 'c1' });
  for (const other of [{ lastSubmitAt: 0 }, { parentSessionId: 'p' }, { mode: 'shell' }, { remote: {} }, { docker: {} }]) {
    expect(s.closedForTelegram({ ...session, ...other })).toBeUndefined();
  }

  const seen: any[] = [];
  let made: any = { id: 'n', resumeSessionId: 'c1' };
  s.app = {
    inject: async (req: any) => {
      seen.push([req.method, req.url, req.payload]);
      return { json: () => (req.url === '/api/sessions' ? { success: true, data: { session: made } } : { success: true }) };
    },
  };
  const closed = s.closedForTelegram(session);
  expect(await deps.reopenSession(closed, () => true)).toEqual({ id: 'n', startedOver: false });
  expect(seen).toEqual([
    ['POST', '/api/sessions', { workingDir: '/x/app', name: 'w1-app', mode: 'claude', resumeSessionId: 'c1' }],
    ['POST', '/api/sessions/n/interactive', {}],
  ]);
  await deps.reopenSession({ ...closed, mode: 'codex', conversation: 't1' }, () => true);
  expect(seen[2][2]).toMatchObject({ mode: 'codex', codexConfig: { resumeSessionId: 't1' } });
  made = { id: 'n' };
  expect(await deps.reopenSession(closed, () => true)).toEqual({ id: 'n', startedOver: true });
  expect(await deps.reopenSession(closed, () => false)).toHaveProperty('error');
});

it('renames keeping the prefix of the tab, and tells the state of a session', async () => {
  const { s, deps } = server();
  const session: any = {
    id: 'a', name: 'w1-app: Velho', mode: 'claude', workingDir: '/x/app', isWorking: false, isBusy: () => false,
    activeTools: [], taskStats: { running: 0 }, contextReport: { tokens: 5, windowSize: 10 }, lastActivityAt: 7,
  };
  s.sessions.set('a', session);
  s.app = { inject: vi.fn(async (req: any) => ({ json: () => ({ success: true, data: { name: req.payload.name } }) })) };
  expect(await deps.rename('a', 'Novo')).toBe(true);
  expect(s.app.inject.mock.calls[0][0]).toMatchObject({ method: 'PUT', payload: { name: 'w1-app: Novo' } });
  expect(deps.info('a')).toMatchObject({ phase: 'idle', agent: 'Claude Code', modelByName: true, clearCommand: '/clear', folder: 'app', activeAt: 7 });
  session.isWorking = true;
  expect(deps.info('a').phase).toBe('working');
  session.screenBlocked = true;
  expect(deps.info('a').phase).toBe('waiting');
  expect(deps.info('zz')).toBeUndefined();
});

it('offers the agents that answer and the cases, and starts a session through quick-start with our own login', async () => {
  vi.stubEnv('CODEMAN_PASSWORD', 'pw');
  try {
    const { s, deps } = server();
    const seen: any[] = [];
    s.app = {
      inject: async (req: any) => {
        seen.push(req);
        const body = req.method === 'GET' ? [{ name: 'app' }] : { success: true, data: { sessionId: 'new' } };
        return { json: () => body };
      },
    };
    const options = await deps.openOptions();
    expect(options.cases).toEqual(['app']);
    expect(options.agents.every((a: any) => ['claude', 'codex'].includes(a.id))).toBe(true);

    s.sessions.set('a', { id: 'a', name: 'w4-app: Outra' });
    const claim = vi.fn((name: string) => !name.startsWith('w5-')); // w5 is being opened by another topic
    expect(await deps.openSession('claude', 'app', 'Corrigir login', claim)).toEqual({ id: 'new' });
    expect(claim.mock.calls).toEqual([['w5-app: Corrigir login'], ['w6-app: Corrigir login']]);
    expect(seen[1]).toMatchObject({
      url: '/api/quick-start',
      headers: { authorization: `Basic ${Buffer.from('admin:pw').toString('base64')}` },
      payload: { mode: 'claude', caseName: 'app', sessionName: 'w6-app: Corrigir login' },
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('answers usage from a recent reading, and reads again only when it has none', async () => {
  const { s, deps } = server();
  s.refreshClaudePlanUsage = vi.fn(async () => false);
  s.refreshCodexPlanUsage = vi.fn(async () => false);
  s.planUsageReadAt.codex = Date.now();
  await deps.usage();
  expect(s.refreshClaudePlanUsage).toHaveBeenCalledOnce();
  expect(s.refreshCodexPlanUsage).not.toHaveBeenCalled();

  setLatestPlanUsage({ fiveHour: { usedPercentage: 4, resetAt: 1 } });
  s.planUsageReadAt.claude = Date.now() - 60_000;
  expect((await deps.usage()).claude).toMatchObject({ fiveHour: { usedPercentage: 4 }, old: false });
  expect(s.refreshClaudePlanUsage).toHaveBeenCalledOnce();
  s.planUsageReadAt.claude = Date.now() - 3_600_000;
  expect((await deps.usage()).claude).toMatchObject({ old: true });

  // An idle session's statusline must not put its older numbers over the account's answer.
  s.claudeReading = { sevenDay: { usedPercentage: 41, resetAt: 1 } };
  setLatestPlanUsage({ sevenDay: { usedPercentage: 36, resetAt: 1 } });
  expect((await deps.usage()).claude.sevenDay.usedPercentage).toBe(41);
});
