/**
 * Writes the favicon catalogue (`src/web/favicon-catalog.ts`, the single source of
 * truth) to `packages/desktop/assets/favicons.json`, which the desktop app embeds to
 * offer the same icons and colours as its Dock icon (View > Dock Icon).
 *
 *   npm run generate:desktop-favicons            # rewrite the file
 *   npm run generate:desktop-favicons -- --check # exit 1 on drift, write nothing
 *
 * The desktop app is Rust and cannot import TypeScript, hence the copy.
 * `test/desktop-favicons-sync.test.ts` pins it against a fresh generation.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { faviconCatalogPayload } from '../src/web/favicon-catalog.js';

const OUT = fileURLToPath(new URL('../packages/desktop/assets/favicons.json', import.meta.url));

export function renderDesktopFavicons(): string {
  return JSON.stringify(faviconCatalogPayload(), null, 2) + '\n';
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const fresh = renderDesktopFavicons();
  let current = '';
  try {
    current = readFileSync(OUT, 'utf8');
  } catch {
    // missing: drift
  }
  if (process.argv.includes('--check')) {
    if (current !== fresh) {
      console.error('packages/desktop/assets/favicons.json is stale: run npm run generate:desktop-favicons');
      process.exit(1);
    }
    console.log('packages/desktop/assets/favicons.json is up to date');
  } else if (current !== fresh) {
    writeFileSync(OUT, fresh);
    console.log('wrote packages/desktop/assets/favicons.json');
  } else {
    console.log('packages/desktop/assets/favicons.json already up to date');
  }
}
