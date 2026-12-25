// Port: none (static analysis). iOS Home Screen app layout: neither WebKit bug it works
// around reproduces in Chromium, so this pins the rules that a device check proved.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import postcss, { type Rule } from 'postcss';

const PUBLIC = join(fileURLToPath(new URL('.', import.meta.url)), '../src/web/public');
const read = (name: string) => readFileSync(join(PUBLIC, name), 'utf8');

function declarations(file: string, selector: string): Record<string, string> {
  const found: Record<string, string> = {};
  postcss.parse(read(file)).walkRules((rule: Rule) => {
    if (!rule.selectors.includes(selector)) return;
    rule.walkDecls((decl) => {
      found[decl.prop] = decl.value;
    });
  });
  return found;
}

describe('iOS Home Screen app', () => {
  const html = read('index.html');

  it('never asks for the translucent status bar', () => {
    expect(html).toMatch(/name="apple-mobile-web-app-status-bar-style" content="default"/);
    expect(html).toContain('viewport-fit=cover');
  });

  it('marks the installed app before first paint', () => {
    const marker = html.indexOf("classList.add('ios-standalone')");
    expect(marker).toBeGreaterThan(0);
    expect(marker).toBeLessThan(html.indexOf('<body'));
  });

  it('makes the document screen-tall so iOS grows the short launch viewport', () => {
    for (const selector of ['html.ios-standalone', 'html.ios-standalone body']) {
      expect(declarations('styles.css', selector)['min-height']).toBe(
        'min(100lvh, calc(100dvh + env(safe-area-inset-top, 0px)))'
      );
    }
  });

  it('gives WebKit a top edge box it accepts', () => {
    expect(html).toContain('class="ios-top-edge"');
    expect(declarations('styles.css', '.ios-top-edge').display).toBe('none');
    const edge = declarations('styles.css', 'html.ios-standalone .ios-top-edge');
    expect(edge.position).toBe('fixed');
    expect(parseInt(edge.height, 10)).toBeGreaterThan(10);
    expect(edge['background-color']).toBe('var(--ios-top-edge)');
    expect(edge['pointer-events']).toBe('none');
    expect(declarations('mobile.css', 'html.ios-standalone[data-skin] .header').background).toBe(
      'var(--ios-top-edge)'
    );
  });

  it('carries the phone toolbar surface down to the screen edge', () => {
    const after = declarations('mobile.css', '.toolbar::after');
    expect(after.top).toBe('100%');
    expect(after.height).toBe('var(--safe-area-bottom)');
  });

  it('opens alerts and panels below the header, status bar inset included', () => {
    for (const panel of ['.toast-container', '.notification-drawer', '.approvals-drawer', '.git-status-panel']) {
      expect(declarations('styles.css', panel).top, panel).toContain(
        'var(--header-height) + var(--safe-area-top)'
      );
    }
  });

  it('starts below the blur and keeps the low toolbar off the rounded corners', () => {
    const root = declarations('styles.css', 'html.ios-standalone');
    expect(root['--safe-area-top']).toContain('min(env(safe-area-inset-top, 0px), 16px)');
    expect(root['--safe-area-bottom']).toBe('min(env(safe-area-inset-bottom, 0px), 2px)');
    expect(declarations('mobile.css', 'html.ios-standalone')['--header-height']).toBe('35px');
    const bar = declarations('mobile.css', 'html.ios-standalone .toolbar');
    expect(bar['padding-left']).toContain('var(--ios-edge-gutter)');
    expect(bar['padding-right']).toContain('var(--ios-edge-gutter)');
  });
});
