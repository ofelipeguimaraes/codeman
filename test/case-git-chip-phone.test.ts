/**
 * The case git chip on phones: a compact button beside the phone's case button (Claude and
 * ChatGPT skins), the git icon alone with a check or mark on its left corner and the worktree
 * count on its right one. It is filled by the same refreshCaseGitChip() as the desktop chip, hides
 * with it (no repository, remote or Docker case, setting off) and opens the same window.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../src/web/public/${name}`, import.meta.url), 'utf8');

describe('case git chip on phones', () => {
  it('sits right after the phone case button and opens the git window', () => {
    const html = read('index.html');
    const caseBtn = html.indexOf('class="btn-toolbar btn-case-mobile"');
    const chip = html.indexOf('id="caseGitChipMobile"');
    expect(caseBtn).toBeGreaterThan(0);
    expect(chip).toBeGreaterThan(caseBtn);
    expect(html.slice(caseBtn, chip).split('<button').length).toBe(2);
    expect(html).toMatch(
      /class="case-git-chip case-git-chip--phone" id="caseGitChipMobile" onclick="app.openCaseGitWindow\(\)"/
    );
  });

  it('is filled and hidden together with the desktop chip', () => {
    const js = read('session-ui.js');
    expect(js).toContain("document.getElementById('caseGitChipMobile')");
    expect(js).toContain('for (const el of [chip, phoneChip])');
    expect(js).toContain('phoneChip.replaceChildren(...parts.map((node) => node.cloneNode(true)));');
    expect(js).toMatch(/case-git-mark \$\{settled \? 'is-clean' : 'is-dirty'\}/);
    expect(js).toContain("part('case-git-count', String(worktrees))");
  });

  it('shows the badges on the phone only and never shows the phone copy on a wide screen', () => {
    const css = read('styles.css');
    expect(css).toMatch(/\.case-git-mark,\s*\.case-git-count \{\s*display: none;/);
    expect(css).toMatch(/@media \(min-width: 769px\) \{\s*\.case-git-chip--phone \{\s*display: none !important;/);
    expect(css).toMatch(/\.case-git-chip--phone:not\(\[hidden\]\) \{\s*display: inline-flex;\s*position: relative;/);
  });
});
