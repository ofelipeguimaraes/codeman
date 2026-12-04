/**
 * @fileoverview The browser-tab icon catalogue (src/web/favicon-catalog.ts) and
 * the two synced settings keys that pick from it.
 *
 * Pins: every template fills to a well-formed SVG with no slot left over, ids are
 * unique and safe, the default pair leaves the page's stock icon alone, unknown
 * ids fall back instead of rendering nothing, and the settings schema refuses an
 * id the catalogue does not have.
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_FAVICON_COLOR,
  DEFAULT_FAVICON_ICON,
  FAVICON_ICONS,
  FAVICON_PALETTES,
  STOCK_FAVICON_SVG,
  faviconCatalogPayload,
  fillFaviconTemplate,
  resolveFaviconSvg,
} from '../src/web/favicon-catalog.js';
import { SettingsUpdateSchema } from '../src/web/schemas.js';

describe('favicon catalogue', () => {
  it('has unique, URL-safe ids', () => {
    for (const list of [FAVICON_ICONS, FAVICON_PALETTES]) {
      const ids = list.map((x) => x.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) expect(id).toMatch(/^[a-z0-9-]{1,40}$/);
    }
    expect(FAVICON_ICONS.some((i) => i.id === DEFAULT_FAVICON_ICON)).toBe(true);
    expect(FAVICON_PALETTES.some((p) => p.id === DEFAULT_FAVICON_COLOR)).toBe(true);
  });

  it('fills every icon in every palette with no slot left over', () => {
    for (const icon of FAVICON_ICONS) {
      for (const palette of FAVICON_PALETTES) {
        const svg = fillFaviconTemplate(icon.svg, palette);
        expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">')).toBe(true);
        expect(svg.endsWith('</svg>')).toBe(true);
        expect(svg).not.toMatch(/\{(bg|fg|ink)\}/);
        expect(svg).not.toMatch(/<script|on\w+=/i);
      }
    }
  });

  it('palette colours are plain hex', () => {
    for (const p of FAVICON_PALETTES) for (const c of [p.bg, p.fg, p.ink]) expect(c).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('leaves the stock icon alone for the default pair and for no settings', () => {
    expect(resolveFaviconSvg({})).toBeNull();
    expect(resolveFaviconSvg({ faviconIcon: DEFAULT_FAVICON_ICON, faviconColor: DEFAULT_FAVICON_COLOR })).toBeNull();
    expect(STOCK_FAVICON_SVG).toContain('M18 4L8 18h6l-2 10 10-14h-6z');
  });

  it('renders a chosen pair, and falls back per key on an unknown id', () => {
    expect(resolveFaviconSvg({ faviconIcon: 'buddy-sphere', faviconColor: 'snow' })).toContain('#f2f2f2');
    // Unknown colour: the default palette, still the chosen drawing.
    const svg = resolveFaviconSvg({ faviconIcon: 'penguin', faviconColor: 'nope' });
    expect(svg).toContain('#3b82f6');
    // Unknown icon with the default colour: the stock icon.
    expect(resolveFaviconSvg({ faviconIcon: '../x', faviconColor: DEFAULT_FAVICON_COLOR })).toBeNull();
  });

  it('the injected payload carries the defaults', () => {
    expect(faviconCatalogPayload().defaults).toEqual({ icon: DEFAULT_FAVICON_ICON, color: DEFAULT_FAVICON_COLOR });
  });

  it('the settings schema accepts catalogue ids only', () => {
    expect(SettingsUpdateSchema.safeParse({ faviconIcon: 'robot-tv', faviconColor: 'grape' }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ faviconIcon: 'not-an-icon' }).success).toBe(false);
    expect(SettingsUpdateSchema.safeParse({ faviconColor: 'not-a-color' }).success).toBe(false);
  });
});
