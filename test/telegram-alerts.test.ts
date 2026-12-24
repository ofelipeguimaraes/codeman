import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPLETE_UNSEEN_MS, providerFailure, TelegramAlerts, telegramCompletionText, telegramFailureText } from '../src/telegram-alerts.js';
import { registerTelegramRoutes } from '../src/web/routes/telegram-routes.js';
import { isSensitivePath } from '../src/web/sensitive-path.js';

const token = '12345:fixture_bot_credentials_only';
const chatId = '123456789';
const session = { id: 's1', name: 'w1-project: Ajuste de faturamento', mode: 'codex', lastSubmitAt: 42 };
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'codeman-telegram-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('Telegram alerts', () => {
  it.each([
    ['codex', '■ unexpected status 401 Unauthorized: invalid API key', 'auth'],
    ['codex', '■ rate limit exceeded: 429', 'limit'],
    ['codex', '■ stream disconnected before completion', 'unavailable'],
    ['codex', '■ unexpected status 400 Bad Request', 'api'],
    ['codex', '■ unexpected status 503\n• Reconnecting… 2/5', null],
    ['claude', '  ⎿  API Error: 401 Unauthorized', 'auth'],
    ['claude', "  ⎿  You've hit your limit · resets 6pm", 'limit'],
    ['claude', "You've hit your 5-hour limit · resets 3:40pm (America/Sao_Paulo) · out of usage credits", 'limit'],
    ['claude', "You've hit your weekly limit · resets Mon 12:00am", 'limit'],
    ['claude', '  ⎿  API Error: 529 Overloaded', 'unavailable'],
    ['claude', '  ⎿  API Error: 529 Overloaded · Retrying in 2s', null],
    ['claude', '● The test mocked an API Error: 503', null],
    ['shell', '■ unexpected status 503', null],
  ])('recognizes the CLI failure for %s and %s', (mode, line, kind) => {
    expect(providerFailure(mode, line)).toBe(kind);
  });

  it('uses the description alone, with the name as fallback', () => {
    const description = telegramFailureText(session, 'VPS Linux', 'unavailable');
    expect(description).toBe('🔴 API indisponível · Ajuste de faturamento · VPS Linux');
    expect(description).not.toContain('\n');
    expect(telegramFailureText({ mode: 'claude', name: 'w2-project' }, 'Mac', 'auth')).toBe(
      '🔴 Falha de autenticação · w2-project · Mac'
    );
  });

  it('writes the alert in the chosen language', () => {
    expect(telegramCompletionText(session, 'Mac', 'en')).toBe('✅ Completed · Ajuste de faturamento · Mac');
    expect(telegramFailureText(session, 'Mac', 'limit', 'zh-CN')).toBe('🟠 已达上限 · Ajuste de faturamento · Mac');
    expect(telegramCompletionText(session, 'Mac')).toBe('✅ Concluído · Ajuste de faturamento · Mac');
  });

  it('marks usage limits in orange and all other failures in red', () => {
    expect(telegramFailureText(session, 'Mac', 'limit')).toMatch(/^🟠 /);
    for (const failure of ['auth', 'unavailable', 'api', 'session'] as const) {
      expect(telegramFailureText(session, 'Mac', failure)).toMatch(/^🔴 /);
    }
  });

  it('stores server settings, keeps the token write-only, and sends a test through the Bot API', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ ok: true }));
    const app = Fastify();
    const alerts = new TelegramAlerts(dir, fetch, async () => 'Mac');
    registerTelegramRoutes(app, alerts);
    try {
      const path = '/api/telegram-alerts';
      const put = (payload: object) => app.inject({ method: 'PUT', url: path, payload });
      expect((await put({ enabled: true })).statusCode).toBe(400);
      expect((await put({ token: '../bogus', chatId, enabled: true })).statusCode).toBe(400);
      const saved = await put({ token, chatId, enabled: true });
      expect(saved.statusCode).toBe(200);
      expect(saved.body).not.toContain(token);
      const config = join(dir, 'telegram-alerts.json');
      expect((await stat(config)).mode & 0o777).toBe(0o600);
      expect(isSensitivePath(config)).toBe(true);
      const otherDevice = await app.inject({ method: 'GET', url: path });
      expect(otherDevice.json().data).toMatchObject({ enabled: true, hasToken: true, chatId });
      expect(otherDevice.body).not.toContain(token);
      expect(await new TelegramAlerts(dir, fetch, async () => 'Mac').status()).toMatchObject({ enabled: true, chatId });

      const test = await app.inject({ method: 'POST', url: `${path}/test`, payload: {} });
      expect(test.json().data.ok).toBe(true);
      expect(fetch).toHaveBeenCalledOnce();
      const [url, init] = fetch.mock.calls[0];
      expect(url.href).toBe(`https://api.telegram.org/bot${token}/sendMessage`);
      expect(JSON.parse(String(init.body))).toMatchObject({
        chat_id: Number(chatId),
        text: '🟢 Teste do Telegram · Mac',
      });
      expect((await put({ language: 'xx' })).statusCode).toBe(400);
      expect((await put({ language: 'en' })).json().data.language).toBe('en');
      expect(await new TelegramAlerts(dir, fetch, async () => 'Mac').status()).toMatchObject({ language: 'en' });
      await app.inject({ method: 'POST', url: `${path}/test`, payload: {} });
      expect(JSON.parse(String(fetch.mock.calls[1][1].body)).text).toBe('🟢 Telegram test · Mac');
      await put({ enabled: false, token: '' });
      expect((await app.inject({ method: 'GET', url: path })).json().data.hasToken).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('deduplicates a Codex pane repaint and a Claude error, and hides raw API details', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ ok: true }));
    const alerts = new TelegramAlerts(dir, fetch, async () => 'VPS Linux');
    await alerts.update({ token, chatId, enabled: true });
    vi.useFakeTimers();
    try {
      const readPane = () => '■ unexpected status 503: private provider text\n›';
      alerts.observe(session, '■', readPane);
      alerts.observe(session, '■', readPane);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetch).toHaveBeenCalledTimes(1);
      const claude = { ...session, id: 's2', mode: 'claude', name: 'w2-project' };
      alerts.notifyClaudeApiError(claude, 'authentication_failed');
      alerts.notifySessionError(claude, 'API Error: 401 private provider text');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      const messages = fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)).text as string);
      expect(messages[0]).toContain('API indisponível');
      expect(messages[1]).toContain('Falha de autenticação');
      expect(messages.join('\n')).not.toContain('private provider text');
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('queues alert bursts and retries a request only when Telegram reports a rate limit', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ ok: true }));
    fetch.mockResolvedValueOnce(Response.json({ ok: false, parameters: { retry_after: 0.01 } }, { status: 429 }));
    const alerts = new TelegramAlerts(dir, fetch, async () => 'Mac');
    await alerts.update({ token, chatId, enabled: true });
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 7; i++) {
        alerts.notifySessionError({ ...session, id: String(i), name: `w${i}-project` }, 'API Error: 503');
      }
      await vi.advanceTimersByTimeAsync(30_050);
      await delay(30);
      expect(fetch).toHaveBeenCalledTimes(8);
      const payloads = fetch.mock.calls.map(([, init]) => init.body);
      expect(payloads[0]).toBe(payloads[1]);
      expect(new Set(payloads).size).toBe(7);
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  async function quietAlerts() {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ ok: true }));
    const activity = { busy: false, blocked: false };
    const alerts = new TelegramAlerts(
      dir,
      fetch,
      async () => 'VPS Linux',
      () => activity
    );
    await alerts.update({ token, chatId, enabled: true });
    vi.useFakeTimers();
    return { fetch, activity, alerts };
  }

  it('sends the alerts of a long refusal as one summary when it ends, minus the ones that stopped being news', async () => {
    const { fetch, alerts } = await quietAlerts();
    try {
      const body = { ok: false, parameters: { retry_after: 3600 } };
      fetch.mockImplementationOnce(async () => Response.json(body, { status: 429 }));
      const failing = (n: number) => ({ ...session, id: `s${n}`, name: `w${n}-project` });
      for (const n of [1, 2, 3]) alerts.notifySessionError(failing(n), 'API Error: 503');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledOnce(); // the others are not even tried
      alerts.working(failing(2));
      await vi.advanceTimersByTimeAsync(3600_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      const { text } = JSON.parse(String(fetch.mock.calls[1][1].body));
      expect(text.split('\n')).toEqual([
        '📬 Avisos que o Telegram recusou antes',
        '',
        '🔴 API indisponível · w1-project · VPS Linux',
        '🔴 API indisponível · w3-project · VPS Linux',
      ]);
      await vi.advanceTimersByTimeAsync(24 * 3600_000);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('notifies completion once, only after the session has worked and stayed quiet', async () => {
    const { fetch, alerts } = await quietAlerts();
    try {
      alerts.idle(session);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).not.toHaveBeenCalled();
      alerts.working(session);
      alerts.idle(session);
      await vi.advanceTimersByTimeAsync(30_000 + COMPLETE_UNSEEN_MS - 1);
      expect(fetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledOnce();
      expect(JSON.parse(String(fetch.mock.calls[0][1].body)).text).toMatch(/^✅ Concluído · [^\n]+$/);
      alerts.idle(session);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('keeps a completion off Telegram once its notice was seen on screen', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ ok: true }));
    const alerts = new TelegramAlerts(dir, fetch, async () => 'VPS Linux', undefined, () => undefined);
    await alerts.update({ token, chatId, enabled: true });
    vi.useFakeTimers();
    try {
      alerts.working(session);
      alerts.idle(session);
      await vi.advanceTimersByTimeAsync(30_000 + 60_000);
      const notice = alerts.attentionFor(session.id)!;
      expect(notice.kind).toBe('complete');
      expect(alerts.acknowledge(session.id, notice.id)).toBe(true);
      await vi.advanceTimersByTimeAsync(COMPLETE_UNSEEN_MS * 2);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('keeps a completion off Telegram when the user typed into the session again', async () => {
    const { fetch, alerts } = await quietAlerts();
    try {
      const typed = { ...session, lastHumanInputAt: 0 };
      alerts.working(typed);
      alerts.idle(typed);
      await vi.advanceTimersByTimeAsync(30_000 + 60_000);
      typed.lastHumanInputAt = Date.now();
      await vi.advanceTimersByTimeAsync(COMPLETE_UNSEEN_MS * 2);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('sends nothing for a muted session, except the answer Telegram asked for', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) =>
      Response.json({ ok: true, result: { has_topics_enabled: true } })
    );
    const alerts = new TelegramAlerts(dir, fetch, async () => 'VPS Linux');
    const post = vi.fn(async () => ({ ok: true }) as const);
    alerts.topics = { post, reload: async () => undefined, state: 'connected', error: null, isMuted: () => true };
    expect(await alerts.update({ token, chatId: '4242', enabled: true, topics: true, usageMode: 'remaining' })).toBeUndefined();
    expect(alerts.topicsConfig()).toMatchObject({ active: true, usageMode: 'remaining' });
    fetch.mockClear();
    vi.useFakeTimers();
    try {
      const live = { ...session };
      alerts.working(live);
      alerts.idle(live);
      await vi.advanceTimersByTimeAsync(COMPLETE_UNSEEN_MS * 2);
      expect(post).not.toHaveBeenCalled();
      live.lastSubmitAt++;
      alerts.askedFromTelegram(live);
      alerts.working(live);
      alerts.idle(live);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(post).toHaveBeenCalledOnce();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      alerts.stop();
    }
    const again = new TelegramAlerts(dir, fetch, async () => 'VPS Linux');
    await again.load();
    expect((await again.status()).usageMode).toBe('remaining');
  });

  it('answers a prompt sent from Telegram without the unseen wait, even with the session in view', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ ok: true }));
    // A screen showing the session acknowledges every notice the moment it is raised.
    const alerts: TelegramAlerts = new TelegramAlerts(dir, fetch, async () => 'VPS Linux', undefined, (id) => {
      const notice = alerts.attentionFor(id);
      if (notice) alerts.acknowledge(id, notice.id);
    });
    await alerts.update({ token, chatId, enabled: true });
    vi.useFakeTimers();
    try {
      const live = { ...session, lastHumanInputAt: Date.now() };
      alerts.askedFromTelegram(live);
      live.lastSubmitAt += 400; // Claude's prompt hook stamps the same submit again
      alerts.working(live);
      alerts.idle(live);
      await vi.advanceTimersByTimeAsync(9000);
      expect(fetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetch).toHaveBeenCalledOnce();

      // The next prompt comes from Codeman: the usual rule applies again.
      live.lastSubmitAt++;
      alerts.working(live);
      alerts.idle(live);
      await vi.advanceTimersByTimeAsync(COMPLETE_UNSEEN_MS * 2);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('sends a failure after the quiet period even while a completion would still be held back', async () => {
    const { fetch, alerts } = await quietAlerts();
    try {
      alerts.working(session);
      alerts.notifyUsageLimit(session);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetch).toHaveBeenCalledOnce();
      expect(JSON.parse(String(fetch.mock.calls[0][1].body)).text).toMatch(/^🟠 Limite atingido · /);
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('cancels a brief idle when automatic approval resumes work', async () => {
    const { fetch, alerts } = await quietAlerts();
    try {
      alerts.working(session);
      alerts.idle(session);
      await vi.advanceTimersByTimeAsync(5000);
      alerts.working(session);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('counts terminal redraws and script output as activity even if the session still says idle', async () => {
    const { fetch, alerts } = await quietAlerts();
    try {
      alerts.working(session);
      alerts.idle(session);
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(10_000);
        alerts.observe(session, 'clock redraw', () => 'Tracking sessions (11m 0…');
        expect(fetch).not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(29_999);
      expect(fetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1 + COMPLETE_UNSEEN_MS);
      expect(fetch).toHaveBeenCalledOnce();
    } finally { alerts.stop(); vi.useRealTimers(); }
  });

  it('restarts the quiet period if output resumes while preparing a notification', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ ok: true }));
    let ready!: (value: string) => void;
    const host = new Promise<string>((resolve) => { ready = resolve; });
    const alerts = new TelegramAlerts(dir, fetch, () => host);
    await alerts.update({ token, chatId, enabled: true });
    vi.useFakeTimers();
    try {
      alerts.working(session);
      alerts.idle(session);
      await vi.advanceTimersByTimeAsync(30_000 + COMPLETE_UNSEEN_MS - 10_000);
      alerts.observe(session, 'script still running', () => 'Script output');
      ready('VPS Linux');
      await vi.advanceTimersByTimeAsync(29_999);
      expect(fetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledOnce();
    } finally { alerts.stop(); vi.useRealTimers(); }
  });

  it('waits for scripts and background tasks to finish before starting the quiet period', async () => {
    const { fetch, alerts, activity } = await quietAlerts();
    try {
      alerts.working(session);
      activity.busy = true;
      alerts.idle(session);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(fetch).not.toHaveBeenCalled();
      activity.busy = false;
      await vi.advanceTimersByTimeAsync(5000 + 30_000 + COMPLETE_UNSEEN_MS - 1);
      expect(fetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('never sends a completion for questions and permission dialogs', async () => {
    const { fetch, alerts, activity } = await quietAlerts();
    try {
      alerts.working(session);
      alerts.idle(session);
      activity.blocked = true;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(fetch).not.toHaveBeenCalled();
      activity.blocked = false;
      alerts.working(session);
      alerts.idle(session);
      await vi.advanceTimersByTimeAsync(30_000 + COMPLETE_UNSEEN_MS);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('suppresses an API error if it disappeared from the current pane', async () => {
    const { fetch, alerts } = await quietAlerts();
    try {
      let pane = '■ unexpected status 503';
      alerts.observe(session, '■', () => pane);
      pane = '• Reconnecting… 2/5';
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).not.toHaveBeenCalled();
      pane = '■ unexpected status 401';
      alerts.observe(session, '■', () => pane);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('ignores generic session errors and cancels pending alerts on a new turn or deletion', async () => {
    const { fetch, alerts } = await quietAlerts();
    const current = { ...session };
    try {
      alerts.notifySessionError(current, 'Tool failed; permission requested');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).not.toHaveBeenCalled();
      alerts.notifyClaudeApiError({ ...current, mode: 'claude' }, 'authentication_failed');
      alerts.forget(current.id);
      alerts.working(current);
      alerts.idle(current);
      current.lastSubmitAt++;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      alerts.stop();
      vi.useRealTimers();
    }
  });

  it('does not repeat a reported API failure when another idle signal arrives', async () => {
    const { fetch, alerts } = await quietAlerts();
    try {
      alerts.working(session);
      alerts.observe(session, '■', () => '■ unexpected status 503');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetch).toHaveBeenCalledOnce();
      alerts.idle(session);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledOnce();
    } finally { alerts.stop(); vi.useRealTimers(); }
  });
});
