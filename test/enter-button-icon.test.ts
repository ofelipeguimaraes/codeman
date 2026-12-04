/**
 * The phone toolbar's Enter button carries a return arrow before its word under the
 * Claude and ChatGPT skins only; every other skin keeps the word alone.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../src/web/public/${name}`, import.meta.url), 'utf8');

describe('Enter button icon', () => {
  it('puts the arrow before the word in the markup', () => {
    const button = read('index.html').match(/<button class="btn-toolbar btn-enter"[\s\S]*?<\/button>/)?.[0] || '';
    expect(button).toMatch(/<svg class="btn-enter-icon"[\s\S]*<\/svg>\s*Enter\s*<\/button>/);
  });

  it('hides the arrow by default and shows it under the product skins', () => {
    expect(read('styles.css')).toMatch(/\.btn-enter-icon \{\s*display: none;/);
    expect(read('mobile.css')).toMatch(
      /html:is\(\[data-skin\^='chatgpt-like'\], \[data-skin\^='claude-like'\]\) \.btn-enter-icon \{\s*display: inline-block;/
    );
  });
});
