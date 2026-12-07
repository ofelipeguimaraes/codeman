/**
 * @fileoverview PNG renders of the chosen browser-tab icon, for the installed app.
 *
 * Chrome (Android and desktop) and iOS pick an installed web app's icon from
 * raster sizes: Chrome prefers a PNG of the exact size over an SVG declared
 * `sizes: "any"`, and iOS reads only `apple-touch-icon`. So an SVG alone at the
 * top of the manifest lost to the stock `icon-192.png`/`icon-512.png`, and every
 * install showed the stock icon whatever App Settings → Appearance → Icon said.
 *
 * This renders the chosen icon (`resolveFaviconSvg`) to PNG with resvg compiled
 * to WebAssembly: no native build, the same bytes on every platform. Two shapes:
 *  - `any`: the icon exactly as the tab shows it, transparent outside its tile.
 *  - `maskable`: the tile colour full bleed and the icon inside the 80% safe
 *    zone, so a launcher that crops to a circle or a squircle never cuts it.
 *
 * Renders are memoized by (svg, size, shape); the catalogue is a compiled
 * constant, so the cache is bounded by icons x palettes x the few sizes routes
 * ask for. The wasm module is loaded once, on the first render.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { PEEK_CLIP } from './favicon-catalog.js';

/** The sizes the routes serve: the manifest's 192 and 512, and iOS's 180. */
export const FAVICON_PNG_SIZES = [180, 192, 512] as const;
export type FaviconPngSize = (typeof FAVICON_PNG_SIZES)[number];
export type FaviconPngShape = 'any' | 'maskable';

/** Percent of the side a maskable icon may use: the W3C safe zone is a circle of 80%. */
const MASKABLE_SAFE_ZONE_PCT = 80;

let wasmReady: Promise<void> | null = null;

function ensureWasm(): Promise<void> {
  if (!wasmReady) {
    const require = createRequire(import.meta.url);
    const wasmPath = require.resolve('@resvg/resvg-wasm/index_bg.wasm');
    wasmReady = readFile(wasmPath)
      .then((bytes) => initWasm(bytes))
      .catch((err: unknown) => {
        // A later request may try again (a transient read error must not stick).
        wasmReady = null;
        throw err;
      });
  }
  return wasmReady;
}

/** The tile colour of an icon SVG: the fill of its first `<rect>`, the tile every catalogue icon starts with. */
export function tileColor(svg: string): string | null {
  const match = /<rect\b[^>]*\bfill=["'](#[0-9a-fA-F]{3,8})["']/.exec(svg);
  return match ? match[1] : null;
}

/**
 * The SVG a maskable icon is drawn from: the tile colour over the whole square
 * and the original icon, scaled into the safe zone, on top. The original is
 * nested as an `<svg>` element, so its own viewBox, gradients and ids stay as
 * they are. A peeking buddy is cropped by the tile (`PEEK_CLIP`); scaled down,
 * that crop would show as straight edges inside the square, so here the crop
 * is widened to the whole square (and the nested viewport left unclipped): the
 * head runs to the edges as it runs to the tile's, and its eyes stay inside.
 */
export function maskableSvg(svg: string): string {
  const bg = tileColor(svg) ?? '#0a0a0a';
  const inset = (100 - MASKABLE_SAFE_ZONE_PCT) / 2;
  const side = MASKABLE_SAFE_ZONE_PCT;
  // The whole square, in the icon's own 64-unit coordinates.
  const reach = (inset / side) * 64;
  const fullBleedClip = `<clipPath id="t"><rect x="${-reach}" y="${-reach}" width="${64 + 2 * reach}" height="${64 + 2 * reach}"/></clipPath>`;
  const inner = svg
    .replace(PEEK_CLIP, fullBleedClip)
    .replace(/^<svg\b/, `<svg x="${inset}" y="${inset}" width="${side}" height="${side}" overflow="visible"`);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
    `<rect width="100" height="100" fill="${bg}"/>${inner}</svg>`
  );
}

/** A short tag that changes with the icon: the `?v=` of its URLs in the manifest and the page. */
export function faviconVersion(svg: string): string {
  return createHash('sha256').update(svg).digest('hex').slice(0, 12);
}

const cache = new Map<string, Buffer>();

/** The icon as a PNG of `size` pixels square. */
export async function renderFaviconPng(svg: string, size: FaviconPngSize, shape: FaviconPngShape): Promise<Buffer> {
  const key = `${shape}:${size}:${svg}`;
  const hit = cache.get(key);
  if (hit) return hit;
  await ensureWasm();
  const source = shape === 'maskable' ? maskableSvg(svg) : svg;
  const resvg = new Resvg(source, { fitTo: { mode: 'width', value: size } });
  try {
    const rendered = resvg.render();
    try {
      const png = Buffer.from(rendered.asPng());
      cache.set(key, png);
      return png;
    } finally {
      rendered.free();
    }
  } finally {
    resvg.free();
  }
}
