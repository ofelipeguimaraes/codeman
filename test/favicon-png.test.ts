/**
 * The chosen browser-tab icon as PNG for the installed app (src/web/favicon-png.ts)
 * and the routes and manifest that hand it out.
 *
 * Chrome picks an installed web app's icon from exact-size PNGs before an SVG
 * declared `sizes: "any"`, and iOS reads only apple-touch-icon, so with only the
 * SVG added every install showed the stock icon. These tests pin that a chosen
 * icon now reaches the manifest as PNGs (and only as PNGs plus its SVG), that
 * the renders have the right size and shape, and that the default icon keeps
 * the manifest and page as they were.
 *
 * Port: 0 (WebServer started in test mode, requests via app.inject).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { WebServer } from '../src/web/server.js';
import { dataPath } from '../src/config/instance.js';
import { PEEK_CLIP, resolveFaviconSvg } from '../src/web/favicon-catalog.js';
import { faviconVersion, maskableSvg, renderFaviconPng, tileColor } from '../src/web/favicon-png.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = join(__dirname, '..', 'src', 'web', 'public');
const CHOSEN = { faviconIcon: 'robot-tv', faviconColor: 'grape' };

function pixel(png: PNG, x: number, y: number): [number, number, number, number] {
  const i = (png.width * y + x) * 4;
  return [png.data[i], png.data[i + 1], png.data[i + 2], png.data[i + 3]];
}

function hexRgb(hex: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

describe('favicon PNG renders', () => {
  const svg = resolveFaviconSvg(CHOSEN)!;

  it('reads the tile colour every catalogue icon starts with', () => {
    expect(tileColor(svg)).toBe('#140a22');
    expect(tileColor('<svg><circle/></svg>')).toBeNull();
  });

  it('renders the icon at the asked size, transparent outside its rounded tile', async () => {
    for (const size of [180, 192, 512] as const) {
      const png = PNG.sync.read(await renderFaviconPng(svg, size, 'any'));
      expect([png.width, png.height]).toEqual([size, size]);
      expect(pixel(png, 0, 0)[3]).toBe(0);
      expect(pixel(png, size >> 1, 4)[3]).toBe(255);
    }
  });

  it('renders a maskable icon full bleed in the tile colour, the icon inside the safe zone', async () => {
    expect(maskableSvg(svg)).toContain('<svg x="10" y="10" width="80" height="80"');
    const png = PNG.sync.read(await renderFaviconPng(svg, 512, 'maskable'));
    const [r, g, b, a] = pixel(png, 0, 0);
    expect([r, g, b]).toEqual(hexRgb('#140a22'));
    expect(a).toBe(255);
  });

  it("widens a peeking buddy's crop to the whole square, so no straight edge shows inside it", async () => {
    const buddy = resolveFaviconSvg({ faviconIcon: 'buddy-sphere', faviconColor: 'snow' })!;
    expect(buddy).toContain(PEEK_CLIP);
    const mask = maskableSvg(buddy);
    expect(mask).not.toContain(PEEK_CLIP);
    expect(mask).toContain('<clipPath id="t"><rect x="-8" y="-8" width="80" height="80"/></clipPath>');
    // The head reaches the square's bottom-right corner instead of stopping short of it.
    const png = PNG.sync.read(await renderFaviconPng(buddy, 512, 'maskable'));
    expect(pixel(png, 511, 511).slice(0, 3)).not.toEqual(hexRgb('#111111'));
    expect(pixel(png, 0, 0).slice(0, 3)).toEqual(hexRgb('#111111'));
  });

  it('memoizes a render', async () => {
    expect(await renderFaviconPng(svg, 192, 'any')).toBe(await renderFaviconPng(svg, 192, 'any'));
  });

  it('tags each icon with a version that changes with it', () => {
    const other = resolveFaviconSvg({ faviconIcon: 'robot-tv', faviconColor: 'mint' })!;
    expect(faviconVersion(svg)).toMatch(/^[0-9a-f]{12}$/);
    expect(faviconVersion(svg)).not.toBe(faviconVersion(other));
  });
});

describe('installed-app icon routes', () => {
  let server: WebServer;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let app: any;
  const settings = (value: Record<string, unknown>) => {
    mkdirSync(dirname(dataPath('settings.json')), { recursive: true });
    writeFileSync(dataPath('settings.json'), JSON.stringify(value));
  };

  beforeAll(async () => {
    server = new WebServer(0);
    await server.start();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app = (server as any).app;
  });
  afterAll(async () => {
    await server.stop();
  });
  beforeEach(() => settings({}));

  it('keeps the stock manifest icons and page icon with the default icon', async () => {
    const manifest = (await app.inject({ method: 'GET', url: '/manifest.json' })).json();
    expect(manifest.icons.map((i: { src: string }) => i.src)).toEqual(['icon-192.png', 'icon-512.png']);
    const page = (await app.inject({ method: 'GET', url: '/' })).body;
    expect(page).toContain('<link rel="apple-touch-icon" href="icon-192.png">');
    const png = await app.inject({ method: 'GET', url: '/favicon-192.png' });
    expect(png.statusCode).toBe(200);
    expect(png.rawPayload.equals(readFileSync(join(publicDir, 'icon-192.png')))).toBe(true);
  });

  it('lists only the chosen icon, as PNGs of the exact sizes, when one is chosen', async () => {
    settings(CHOSEN);
    const v = faviconVersion(resolveFaviconSvg(CHOSEN)!);
    const manifest = (await app.inject({ method: 'GET', url: '/manifest.json' })).json();
    expect(manifest.icons).toEqual([
      { src: `favicon-192.png?v=${v}`, sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: `favicon-512.png?v=${v}`, sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: `favicon-maskable-192.png?v=${v}`, sizes: '192x192', type: 'image/png', purpose: 'maskable' },
      { src: `favicon-maskable-512.png?v=${v}`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: `favicon.svg?v=${v}`, sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    ]);
    const page = (await app.inject({ method: 'GET', url: '/' })).body;
    expect(page).toContain(`<link rel="apple-touch-icon" href="apple-touch-icon.png?v=${v}">`);
  });

  it('serves each PNG at its size, never cached for good', async () => {
    settings(CHOSEN);
    for (const [url, size] of [
      ['/favicon-192.png', 192],
      ['/favicon-512.png', 512],
      ['/favicon-maskable-192.png', 192],
      ['/favicon-maskable-512.png', 512],
      ['/apple-touch-icon.png', 180],
    ] as const) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['content-type'], url).toBe('image/png');
      expect(res.headers['cache-control'], url).toBe('no-cache');
      const png = PNG.sync.read(res.rawPayload);
      expect([png.width, png.height], url).toEqual([size, size]);
    }
  });
});
