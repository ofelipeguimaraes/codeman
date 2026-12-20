import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramAlerts } from '../src/telegram-alerts.js';
import type { SessionPort } from '../src/web/ports/session-port.js';
import { installRouteErrorHandler } from '../src/web/route-error-handler.js';
import { registerSessionAttentionRoutes } from '../src/web/routes/session-attention-routes.js';

let dir: string;
let alerts: TelegramAlerts;
const session = () => ({ id: 'notice-session', name: 'Fictional task', mode: 'codex', lastSubmitAt: 42 });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'codeman-attention-'));
  vi.useFakeTimers();
});

afterEach(async () => {
  alerts?.stop();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function detector() {
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  const changed = vi.fn();
  const activity = { busy: false, blocked: false };
  alerts = new TelegramAlerts(dir, fetch, async () => 'Test lab', () => activity, changed);
  return { fetch, changed, activity };
}

describe('confirmed session attention', () => {
  it('confirms once after 30 quiet seconds without enabling or contacting Telegram', async () => {
    const { fetch, changed } = detector();
    const s = session();
    alerts.working(s);
    alerts.idle(s);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(alerts.attentionFor(s.id)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    const notice = alerts.attentionFor(s.id);
    expect(notice).toMatchObject({ kind: 'complete', createdAt: expect.any(Number) });
    alerts.idle(s);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(alerts.attentionFor(s.id)).toEqual(notice);
    expect(changed).toHaveBeenCalledExactlyOnceWith(s.id);
    expect(fetch).not.toHaveBeenCalled();
    expect((await alerts.status()).enabled).toBe(false);
  });

  it('does not confuse background work or an unanswered dialog with completion', async () => {
    const { activity, changed } = detector();
    const s = session();
    activity.busy = true;
    alerts.working(s);
    alerts.idle(s);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(changed).not.toHaveBeenCalled();
    activity.busy = false;
    await vi.advanceTimersByTimeAsync(5_000 + 29_999);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(alerts.attentionFor(s.id)?.kind).toBe('complete');

    s.lastSubmitAt++;
    activity.blocked = true;
    alerts.working(s);
    alerts.idle(s);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(changed).toHaveBeenCalledOnce();
  });

  it.each([
    ['■ unexpected status 401 Unauthorized', 'auth'],
    ['■ rate limit exceeded: 429', 'limit'],
    ['■ unexpected status 503: fixture detail', 'unavailable'],
    ['■ unexpected status 400 Bad Request', 'api'],
  ])('publishes the confirmed failure category for %s without provider details', async (pane, kind) => {
    const { fetch } = detector();
    const s = session();
    alerts.observe(s, pane, () => pane);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(alerts.attentionFor(s.id)).toMatchObject({ kind });
    expect(JSON.stringify(alerts.attentionFor(s.id))).not.toContain('fixture detail');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('cancels a transient API failure when the CLI recovers before confirmation', async () => {
    const { changed } = detector();
    const s = session();
    let pane = '■ unexpected status 503';
    alerts.observe(s, pane, () => pane);
    await vi.advanceTimersByTimeAsync(20_000);
    pane = '›';
    await vi.advanceTimersByTimeAsync(40_000);
    expect(changed).not.toHaveBeenCalled();
    expect(alerts.attentionFor(s.id)).toBeNull();
  });

  it('keeps an unread event through later work and protects a newer event from a stale acknowledgement', async () => {
    detector();
    const s = session();
    alerts.working(s);
    alerts.idle(s);
    await vi.advanceTimersByTimeAsync(30_000);
    const first = alerts.attentionFor(s.id)!;
    s.lastSubmitAt++;
    alerts.working(s);
    expect(alerts.attentionFor(s.id)).toEqual(first);
    alerts.idle(s);
    await vi.advanceTimersByTimeAsync(30_000);
    const second = alerts.attentionFor(s.id)!;
    expect(second.id).not.toBe(first.id);
    expect(alerts.acknowledge(s.id, first.id)).toBe(false);
    expect(alerts.attentionFor(s.id)).toEqual(second);
    expect(alerts.acknowledge(s.id, second.id)).toBe(true);
    expect(alerts.attentionFor(s.id)).toBeNull();
    alerts.idle(s);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(alerts.attentionFor(s.id)).toBeNull();
  });

  it('cleans up deleted sessions and never generates events for unsupported CLI modes', async () => {
    const { changed } = detector();
    const s = session();
    alerts.working(s);
    alerts.idle(s);
    alerts.forget(s.id);
    alerts.working({ ...s, mode: 'shell' });
    alerts.idle({ ...s, mode: 'shell' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(changed).not.toHaveBeenCalled();
    expect(alerts.attentionFor(s.id)).toBeNull();
  });
});

describe('session attention acknowledgement route', () => {
  it('validates input and scopes acknowledgements to the authenticated session owner', async () => {
    const { changed } = detector();
    const s = { ...session(), owner: 'alice' };
    alerts.working(s);
    alerts.idle(s);
    await vi.advanceTimersByTimeAsync(30_000);
    const notice = alerts.attentionFor(s.id)!;
    vi.useRealTimers();
    vi.stubEnv('CODEMAN_MULTIUSER', '1');
    const app = Fastify();
    let username = 'bob';
    app.addHook('onRequest', async (req) => {
      req.authUser = { username, role: 'user' };
    });
    const ctx = { sessions: new Map([[s.id, s]]) } as unknown as SessionPort;
    registerSessionAttentionRoutes(app, ctx, alerts);
    installRouteErrorHandler(app);
    const url = `/api/sessions/${s.id}/attention/acknowledge`;
    try {
      expect((await app.inject({ method: 'POST', url, payload: { noticeId: notice.id } })).statusCode).toBe(404);
      expect(alerts.attentionFor(s.id)).toEqual(notice);
      username = 'alice';
      expect((await app.inject({ method: 'POST', url, payload: { noticeId: 'invalid' } })).statusCode).toBe(400);
      const response = await app.inject({ method: 'POST', url, payload: { noticeId: notice.id } });
      expect(response.json()).toEqual({ success: true, data: { acknowledged: true, attention: null } });
      expect(changed).toHaveBeenCalledTimes(2);
      expect(alerts.attentionFor(s.id)).toBeNull();
    } finally {
      await app.close();
    }
  });
});
