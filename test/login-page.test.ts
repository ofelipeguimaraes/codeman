/**
 * The sign-in form served as the body of a 401 page load (src/web/login-page.ts):
 * it must appear only for page loads, add no second way in, and keep the rate limits.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { WebServer } from '../src/web/server.js';
import { TmuxManager } from '../src/tmux-manager.js';
import { LOGIN_PALETTES, loginPage } from '../src/web/login-page.js';
import { AUTH_FAILURE_MAX } from '../src/config/auth-config.js';

vi.spyOn(TmuxManager, 'isTmuxAvailable').mockReturnValue(true);

const basic = (user: string, pass: string) => 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
const BROWSER = { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)' };
const PAGE = { ...BROWSER, Accept: 'text/html,application/xhtml+xml' };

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

  it('answers a page load with the form, a 401 that opens no browser dialog', async () => {
    const res = await fetch(`${base}/`, { headers: PAGE });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBeNull();
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('autocomplete="current-password"');
  });

  it('greets with the name alone', async () => {
    const page = await (await fetch(`${base}/`, { headers: PAGE })).text();
    expect(page).toContain('<h1>Codeman</h1>');
    expect(page).not.toMatch(/bem-vindo|Welcome/);
  });

  it('tells crawlers to stay away without a sign-in, on every answer', async () => {
    const robots = await fetch(`${base}/robots.txt`);
    expect([robots.status, await robots.text()]).toEqual([200, 'User-agent: *\nDisallow: /\n']);
    const signedIn = { Authorization: basic('admin', 'senha-fictícia') };
    for (const [path, headers] of [
      ['/', PAGE],
      ['/api/status', {}],
      ['/', signedIn],
      ['/api/status', signedIn],
    ] as const) {
      const res = await fetch(`${base}${path}`, { headers });
      await res.text();
      expect(res.headers.get('x-robots-tag'), path).toContain('noindex');
    }
    const page = await (await fetch(`${base}/`, { headers: PAGE })).text();
    expect(page).toContain('<meta name="robots" content="noindex');
  });

  it('keeps the plain answer for the API and for background fetches', async () => {
    const api = await fetch(`${base}/api/status`, { headers: PAGE });
    expect([api.status, await api.text()]).toEqual([401, 'Unauthorized']);
    // Node fetch sends Sec-Fetch-Mode: cors, so it gets the plain background response.
    const background = await fetch(`${base}/`);
    expect([background.status, await background.text()]).toEqual([401, 'Unauthorized']);
    expect(background.headers.get('www-authenticate')).toBeNull();
  });

  it('gives a browser no challenge and no access on a wrong password or none', async () => {
    for (const extra of [{}, { Authorization: basic('admin', 'wrong') }]) {
      const res = await fetch(`${base}/api/status`, { headers: { ...BROWSER, ...extra } });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBeNull();
      expect(res.headers.get('set-cookie')).toBeNull();
    }
  });

  it('signs in with the right password and the cookie then opens the app', async () => {
    const headers = { ...PAGE, Authorization: basic('admin', 'senha-fictícia') };
    const res = await fetch(`${base}/`, { headers });
    expect(res.status).toBe(200);
    await res.text(); // an unread body keeps the connection open and server.stop() waiting
    const cookie = /codeman_session=[^;]+/.exec(res.headers.get('set-cookie') ?? '')![0];
    const app = await fetch(`${base}/`, { headers: { ...PAGE, cookie } });
    expect(app.status).toBe(200);
    expect(await app.text()).toContain('id="sessionTabs"');
  });

  it('counts form attempts against the usual limit', async () => {
    const headers = { ...PAGE, Authorization: basic('admin', 'wrong') };
    const attempt = async () => {
      const res = await fetch(`${base}/`, { headers });
      await res.text();
      return res.status;
    };
    for (let i = 0; i < AUTH_FAILURE_MAX; i++) expect(await attempt()).toBe(401);
    expect(await attempt()).toBe(429);
  });
});

describe('sign-in page look', () => {
  const publicDir = join(import.meta.dirname, '../src/web/public');
  const css = readFileSync(join(publicDir, 'styles.css'), 'utf8');

  it('carries the same palette and font as every skin in styles.css', () => {
    const names = ['bg-dark', 'bg-input', 'text', 'text-dim', 'text-muted', 'accent', 'accent-ink', 'red'];
    const skins = [...css.matchAll(/\nhtml\[data-skin="([\w-]+)"\] \{\n([\s\S]*?)\n\}/g)].filter((m) =>
      m[2].includes('--bg-dark:')
    );
    expect(skins.map((m) => m[1]).sort()).toEqual(Object.keys(LOGIN_PALETTES).sort());
    for (const [, skin, body] of skins) {
      const value = (name: string, text = body) => new RegExp(`--${name}:\\s*([^;]+);`).exec(text)?.[1];
      const family = css.match(
        new RegExp(`\\nhtml\\[data-skin\\^=['"]${skin.replace(/-(light|dark)$/, '')}-?['"]\\] \\{\\n([\\s\\S]*?)\\n\\}`)
      )?.[1];
      const font = (value('ui-font') ?? value('ui-font', family ?? '') ?? '').match(/^'(Manrope|Nunito)'/)?.[1];
      expect(LOGIN_PALETTES[skin], skin).toEqual([
        ...names.map((name) => value(name)),
        font?.toLowerCase() ?? 'system',
      ]);
    }
  });

  it('carries only the chosen skin, its font and the chosen icon', () => {
    const page = loginPage({ skin: 'chatgpt-like', language: 'pt-BR', logoSvg: '<svg id="mine"/>', publicDir });
    expect(page).toContain('chatgpt-like-dark');
    expect(page).not.toContain('solarized-light');
    expect(page).toContain("font-family:'nunito'");
    expect(page).not.toContain("font-family:'manrope'");
    expect(page).toContain(encodeURIComponent('<svg id="mine"/>'));
  });

  it('cannot be broken out of by a stored value', () => {
    expect(loginPage({ skin: '</script><b>' })).not.toContain('</script><b>');
  });
});
