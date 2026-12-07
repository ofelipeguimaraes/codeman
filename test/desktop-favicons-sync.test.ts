/**
 * The desktop app's Dock icon offers the browser-tab icon catalogue through a
 * generated copy (packages/desktop/assets/favicons.json); it must match
 * src/web/favicon-catalog.ts exactly.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderDesktopFavicons } from '../scripts/generate-desktop-favicons.mts';

describe('desktop favicon catalogue', () => {
  it('matches src/web/favicon-catalog.ts (run npm run generate:desktop-favicons)', () => {
    const file = readFileSync(new URL('../packages/desktop/assets/favicons.json', import.meta.url), 'utf8');
    expect(file).toBe(renderDesktopFavicons());
  });
});
