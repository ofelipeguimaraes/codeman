/** @fileoverview Claude plan usage read from Anthropic. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseClaudeUsage, readClaudePlanUsage } from '../src/claude-plan-usage.js';

const ORIG = process.env.CLAUDE_CONFIG_DIR;
let dir: string | null = null;

function login(accessToken: string, expiresAt: number, plan: { subscriptionType?: string; rateLimitTier?: string } = {}) {
  dir = mkdtempSync(join(tmpdir(), 'claude-usage-'));
  writeFileSync(join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken, expiresAt, ...plan } }));
  process.env.CLAUDE_CONFIG_DIR = dir;
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
  if (ORIG === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = ORIG;
});

describe('Claude plan usage', () => {
  it('maps five_hour and seven_day to the chip windows', () => {
    const t = parseClaudeUsage({
      five_hour: { utilization: 10, resets_at: '2026-11-30T08:00:00+00:00' },
      seven_day: { utilization: 9, resets_at: '2026-12-06T17:00:00+00:00' },
    });
    expect(t?.fiveHour).toEqual({ usedPercentage: 10, resetAt: Date.parse('2026-11-30T08:00:00+00:00') });
    expect(t?.sevenDay?.usedPercentage).toBe(9);
  });

  it('prefers the scoped Fable window, even when it is not the active limit', () => {
    const reset = '2026-12-06T17:00:00Z';
    const scoped = { kind: 'weekly_scoped', percent: 0, resets_at: reset, is_active: false };
    const t = parseClaudeUsage({
      seven_day: { utilization: 32, resets_at: reset },
      seven_day_fable: { utilization: 41, resets_at: reset },
      limits: [
        null,
        { ...scoped, scope: { model: { display_name: 'Sonnet' } } },
        { ...scoped, kind: 'weekly_all', scope: { model: { display_name: 'Fable' } } },
        { ...scoped, resets_at: null, scope: { model: { display_name: 'Fable' } } },
        { ...scoped, scope: { model: { display_name: 'Fable' } } },
      ],
    });

    expect(t).toEqual({
      sevenDay: { usedPercentage: 32, resetAt: Date.parse(reset) },
      fableWeekly: { usedPercentage: 0, resetAt: Date.parse(reset) },
    });
  });

  it.each(['seven_day_fable', 'seven_day_overage_included'])('reads a legacy Fable window at %s', (field) => {
    const reset = '2026-12-06T17:00:00Z';
    expect(parseClaudeUsage({ [field]: { utilization: 71, resets_at: reset } })).toEqual({
      fableWeekly: { usedPercentage: 71, resetAt: Date.parse(reset) },
    });
  });

  it('returns null when there is no window', () => {
    expect(parseClaudeUsage({ five_hour: null, seven_day: { utilization: null } })).toBeNull();
    expect(parseClaudeUsage(null)).toBeNull();
  });

  it('skips the usage request when the credentials have expired', async () => {
    login('tok-old', Date.now() - 1000, { subscriptionType: 'pro' });
    const fetchUsage = vi.fn<typeof fetch>();
    expect(await readClaudePlanUsage(fetchUsage)).toEqual({ planName: 'Pro', usage: null });
    expect(fetchUsage).not.toHaveBeenCalled();
  });

  it('keeps the plan from the login when the usage endpoint is rate-limited', async () => {
    login('tok-ok', Date.now() + 3_600_000, {
      subscriptionType: 'max',
      rateLimitTier: 'default_claude_max_5x',
    });
    const ok = vi.fn(
      async () => new Response(JSON.stringify({ five_hour: { utilization: 42, resets_at: '2026-11-30T08:00:00Z' } }))
    );
    const usage = await readClaudePlanUsage(ok as unknown as typeof fetch);
    expect(usage).toEqual({
      planName: 'Max 5x',
      usage: { fiveHour: { usedPercentage: 42, resetAt: Date.parse('2026-11-30T08:00:00Z') } },
    });
    const init = (ok.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-ok');
    const bad = vi.fn(async () => new Response(null, { status: 429 }));
    expect(await readClaudePlanUsage(bad as unknown as typeof fetch)).toEqual({ planName: 'Max 5x', usage: null });
  });
});
