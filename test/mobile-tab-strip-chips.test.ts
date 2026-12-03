/**
 * @fileoverview The phone header's tab strip must read as live tabs.
 *
 * It used to render every inactive tab transparent: grey 11px text floating in
 * unmarked gaps, a boxed Alt+N digit in each (a phone has no Alt key), names cut
 * to 50px so a shared `w1-` prefix was most of what showed. On a phone it looked like
 * a row of disabled labels.
 *
 * The fix is four small rules in the phone block of mobile.css, and each has a
 * way to be silently undone, which is what this file fences:
 *
 * - The chip rule is written `:where(.header) .session-tab` so it stays at
 *   (0,1,0). Written `.header .session-tab` it would be (0,2,0), tie with the
 *   per-colour `.session-tab[data-color="red"]` left border in styles.css, and
 *   win on source order (mobile.css loads later): every colour-tagged tab would
 *   lose its identity stripe.
 *
 * Parsed with postcss because the declarations live in nested at-rules. The
 * rendered geometry is checked separately in test/mobile/tabs.test.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss, { type Declaration, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const CSS = readFileSync(resolve(import.meta.dirname, '../src/web/public/mobile.css'), 'utf8');
const ROOT = postcss.parse(CSS);
const PHONE_QUERY = '(max-width: 599px)';

/** Declarations of the rule matching `selector` inside the phone block (later rules win). */
function phoneDeclarations(selector: string): Record<string, string> {
  const found: Record<string, string> = {};
  ROOT.walkAtRules('media', (atRule) => {
    if (atRule.params !== PHONE_QUERY) return;
    atRule.walkRules((rule: Rule) => {
      if (!rule.selectors.map((s) => s.trim()).includes(selector)) return;
      rule.walkDecls((decl: Declaration) => {
        found[decl.prop] = decl.value.trim();
      });
    });
  });
  return found;
}

describe('phone header tab strip', () => {
  describe('chips', () => {
    const chip = phoneDeclarations(':where(.header) .session-tab');

    it('gives every header tab a fill and border from the skin control tokens', () => {
      // Tokens, not literals: the four light skins repaint the header with
      // --glass-bg and define their own --control-* values.
      expect(chip.background).toMatch(/^var\(--control-bg/);
      expect(chip['border-color']).toMatch(/^var\(--control-border/);
      expect(chip.color).toBe('var(--text)');
    });

    it('keeps the chip selector at (0,1,0) so per-colour borders still win', () => {
      // The lookup above only matches the exact `:where(.header)` spelling, so a
      // rewrite to `.header .session-tab` leaves it empty and fails here.
      expect(Object.keys(chip).length).toBeGreaterThan(0);
      expect(phoneDeclarations('.header .session-tab')).toEqual({});
    });

    it('hides the Alt+N digit, which a phone has no key for', () => {
      expect(phoneDeclarations(':where(.header) .session-tab .tab-number').display).toBe('none');
    });

    it('drops the empty action container on inactive tabs only', () => {
      // The active tab's gear and close live in .tab-actions, so the rule must
      // stay scoped to :not(.active).
      expect(phoneDeclarations(':where(.header) .session-tab:not(.active) .tab-actions').display).toBe('none');
      expect(phoneDeclarations(':where(.header) .session-tab .tab-actions')).toEqual({});
    });

    it('leaves enough name to get past a shared w1- prefix', () => {
      const maxWidth = Number.parseFloat(phoneDeclarations('.session-tab .tab-name')['max-width'] ?? '');
      expect(maxWidth).toBeGreaterThanOrEqual(72);
    });
  });
});
