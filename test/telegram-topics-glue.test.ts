// @vitest-environment node
/**
 * The lines in WebServer that make the Telegram topics exist: tab events, dialogs, a real delete (never
 * a detach), and the close that a deleted topic asks for. A real WebServer, never started.
 */
import { expect, it, vi } from 'vitest';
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
  expect(topics.sessionDeleted).toHaveBeenCalledWith('gone');
});
