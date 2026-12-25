/**
 * The sign-in form served as the body of a 401 page load (src/web/login-page.ts):
 * it must appear only for page loads, add no second way in, and keep the rate limits.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { WebServer } from '../src/web/server.js';
import { TmuxManager } from '../src/tmux-manager.js';
import { AUTH_FAILURE_MAX } from '../src/config/auth-config.js';

vi.spyOn(TmuxManager, 'isTmuxAvailable').mockReturnValue(true);

const basic = (user: string, pass: string) => 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
const PAGE = { Accept: 'text/html,application/xhtml+xml' };

describe('sign-in page', () => {
  let server: WebServer;
  let base: string;

  beforeEach(async () => {
    process.env.CODEMAN_USERNAME = 'admin';
    process.env.CODEMAN_PASSWORD = 'senha-fictícia';
    server = new WebServer(0, false, true);
    await server.start();
    base = `http://localhost:${server.boundPort}`;
  });

  afterEach(async () => {
    await server.stop();
    delete process.env.CODEMAN_USERNAME;
    delete process.env.CODEMAN_PASSWORD;
  });

  it('answers a page load with the form, still a 401 with the challenge', async () => {
    const res = await fetch(`${base}/`, { headers: PAGE });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Basic realm="Codeman"');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('autocomplete="current-password"');
  });

  it('keeps the plain answer for the API and for non-browser clients', async () => {
    const api = await fetch(`${base}/api/status`, { headers: PAGE });
    expect([api.status, await api.text()]).toEqual([401, 'Unauthorized']);
    const cli = await fetch(`${base}/`);
    expect([cli.status, await cli.text()]).toEqual([401, 'Unauthorized']);
  });

  it('gives a form attempt no challenge and no access on a wrong password or none', async () => {
    for (const extra of [{}, { Authorization: basic('admin', 'wrong') }]) {
      const res = await fetch(`${base}/api/status`, { headers: { 'X-Codeman-Login': '1', ...extra } });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBeNull();
      expect(res.headers.get('set-cookie')).toBeNull();
    }
  });

  it('signs in with the right password and the cookie then opens the app', async () => {
    const headers = { ...PAGE, 'X-Codeman-Login': '1', Authorization: basic('admin', 'senha-fictícia') };
    const res = await fetch(`${base}/`, { headers });
    expect(res.status).toBe(200);
    await res.text(); // an unread body keeps the connection open and server.stop() waiting
    const cookie = /codeman_session=[^;]+/.exec(res.headers.get('set-cookie') ?? '')![0];
    const app = await fetch(`${base}/`, { headers: { ...PAGE, cookie } });
    expect(app.status).toBe(200);
    expect(await app.text()).toContain('id="sessionTabs"');
  });

  it('counts form attempts against the usual limit', async () => {
    const headers = { ...PAGE, 'X-Codeman-Login': '1', Authorization: basic('admin', 'wrong') };
    for (let i = 0; i < AUTH_FAILURE_MAX; i++) expect((await fetch(`${base}/`, { headers })).status).toBe(401);
    expect((await fetch(`${base}/`, { headers })).status).toBe(429);
  });
});
