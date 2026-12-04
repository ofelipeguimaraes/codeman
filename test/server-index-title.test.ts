/**
 * Verifies that WebServer templates the `<title>` tag in the served index.html.
 *
 * Fork change: the title is the configured display name only, never
 * `codeman:<host>`. With no name configured it is `codeman`; with one it is
 * that name, HTML-escaped so it cannot break out of the title tag. The
 * `titleHostname` argument (CLI flag `--title-hostname`) still parses but no
 * longer shows anywhere in the title.
 *
 * Strategy: construct WebServer with port 0 / testMode (no network activity
 * until start()) and call the private `renderIndexHtml()` method directly,
 * with an isolated data dir whose settings.json carries the display name.
 *
 * Port: N/A (no server start)
 */

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { WebServer } from '../src/web/server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const indexHtmlPath = join(__dirname, '..', 'src', 'web', 'public', 'index.html');
const rawTemplate = readFileSync(indexHtmlPath, 'utf-8');

async function render(host?: string): Promise<string> {
  // 4th arg is the bind host; the title hostname is the 5th arg.
  const server = new WebServer(0, false, true, '127.0.0.1', host);
  // renderIndexHtml is async (it reads settings.json).
  return (server as unknown as { renderIndexHtml: () => Promise<string> }).renderIndexHtml();
}

function setDisplayName(name?: string): void {
  writeFileSync(join(process.env.CODEMAN_DATA_DIR!, 'settings.json'), JSON.stringify(name === undefined ? {} : { displayName: name }));
}

describe('WebServer index.html <title> templating', () => {
  // A fresh data dir per test, so the developer's real settings never leak in.
  const _prevDataDir = process.env.CODEMAN_DATA_DIR;
  beforeEach(() => {
    process.env.CODEMAN_DATA_DIR = mkdtempSync(join(tmpdir(), 'codeman-title-test-'));
  });
  afterAll(() => {
    if (_prevDataDir === undefined) delete process.env.CODEMAN_DATA_DIR;
    else process.env.CODEMAN_DATA_DIR = _prevDataDir;
  });

  it('is "codeman" when no display name is configured', async () => {
    setDisplayName();
    const html = await render();
    expect(html).toContain('<title>codeman</title>');
    expect(html).not.toContain('<title>Codeman</title>');
  });

  it('is the configured display name alone, without a hostname', async () => {
    setDisplayName('VPS');
    const html = await render('laptop');
    expect(html.match(/<title>(.*?)<\/title>/)?.[1]).toBe('VPS');
  });

  it('ignores --title-hostname', async () => {
    setDisplayName();
    const htmlA = await render('host-a');
    const htmlB = await render('host-b');
    expect(htmlA).toContain('<title>codeman</title>');
    expect(htmlB).toContain('<title>codeman</title>');
  });

  it('falls back to "codeman" for a blank display name', async () => {
    setDisplayName('   ');
    expect(await render()).toContain('<title>codeman</title>');
  });

  it('HTML-escapes < > & in the display name so it cannot break out of the title tag', async () => {
    setDisplayName('<script>alert(1)</script>');
    const html = await render();
    expect(html).toContain('<title>&lt;script&gt;alert(1)&lt;/script&gt;</title>');
    expect(html).not.toContain('<script>alert(1)</script></title>');
  });

  it('escapes an ampersand without double-encoding', async () => {
    setDisplayName('a&b');
    const html = await render();
    expect(html).toContain('<title>a&amp;b</title>');
    expect(html).not.toContain('&amp;amp;');
  });

  it('only substitutes the <title> tag; the rest of the template is identical (modulo asset cache-busting)', async () => {
    setDisplayName();
    // renderIndexHtml also appends ?v=<mtime> cache-bust params to same-origin .js/.css refs and
    // injects `window.__codeman*` data scripts (CLI availability, catalogs, mode lists, the fork's
    // own flags) before </head>; strip them all so the title is the only other change.
    const html = (await render())
      .replace(/(\.(?:js|css))\?v=[^"]*/g, '$1')
      .replace(/<script>window\.__codeman\w+=[[{].*?[\]}];<\/script>\n/g, '');
    const beforeTitle = rawTemplate.split('<title>Codeman</title>')[0];
    const afterTitle = rawTemplate.split('<title>Codeman</title>')[1];
    expect(html.startsWith(beforeTitle)).toBe(true);
    expect(html.endsWith(afterTitle)).toBe(true);
    const expectedDelta = `<title>codeman</title>`.length - `<title>Codeman</title>`.length;
    expect(html.length - rawTemplate.length).toBe(expectedDelta);
  });

  it('replaces the <title> placeholder exactly once', async () => {
    setDisplayName('VPS');
    const html = await render();
    expect(html.split('<title>VPS</title>').length - 1).toBe(1);
    expect(html.split('<title>Codeman</title>').length - 1).toBe(0);
  });
});
