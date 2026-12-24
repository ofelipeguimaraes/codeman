/** @fileoverview Claude plan usage read from Anthropic. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseClaudeUsage, readClaudePlanUsage } from '../src/claude-plan-usage.js';

const ORIG = process.env.CLAUDE_CONFIG_DIR;
let dir: string | null = null;

function login(
  accessToken: string,
  expiresAt: number,
  plan: { subscriptionType?: string; rateLimitTier?: string } = {}
) {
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
  it('detects an upgrade even while the local login still reports the old tier', async () => {
    login('tok-ok', Date.now() + 3_600_000, { subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' });
    const fetchImpl = vi.fn(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith('/profile')
              ? { organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' } }
              : { five_hour: { utilization: 42, resets_at: '2026-11-30T08:00:00Z' } }
          )
        )
    );
    expect(await readClaudePlanUsage(fetchImpl as unknown as typeof fetch)).toMatchObject({
      planName: 'Max 20x',
      usage: { fiveHour: { usedPercentage: 42 } },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('uses the current display name when the provider renames the subscription', async () => {
    login('tok-ok', Date.now() + 3_600_000);
    const fetchImpl = async () =>
      new Response(
        JSON.stringify({
          organization: {
            plan_display_name: 'Ultra',
            organization_type: 'claude_max',
            rate_limit_tier: 'default_claude_max_20x',
          },
        })
      );
    expect(await readClaudePlanUsage(fetchImpl as typeof fetch)).toEqual({ planName: 'Ultra', usage: null });
  });

  it.each(['error', 'malformed', 'unavailable'])(
    'retains usage and the cached plan if the profile is %s',
    async (failure) => {
      login('tok-ok', Date.now() + 3_600_000, { subscriptionType: 'pro' });
      const fetchImpl = async (url: string) => {
        if (url.endsWith('/profile')) {
          if (failure === 'error') throw new Error('offline');
          if (failure === 'malformed') return new Response('invalid json');
          return new Response('', { status: 403 });
        }
        return new Response(JSON.stringify({ five_hour: { utilization: 42, resets_at: '2026-11-30T08:00:00Z' } }));
      };
      expect(await readClaudePlanUsage(fetchImpl as typeof fetch)).toMatchObject({
        planName: 'Pro',
        usage: { fiveHour: { usedPercentage: 42 } },
      });
    }
  );

  it.each(['error', 'rate-limited'])('updates the plan even if the quota endpoint is %s', async (failure) => {
    login('tok-ok', Date.now() + 3_600_000, { subscriptionType: 'pro' });
    const fetchImpl = async (url: string) => {
      if (url.endsWith('/profile'))
        return new Response(
          JSON.stringify({
            organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' },
          })
        );
      if (failure === 'error') throw new Error('offline');
      return new Response('', { status: 429 });
    };
    expect(await readClaudePlanUsage(fetchImpl as typeof fetch)).toEqual({ planName: 'Max 20x', usage: null });
  });

  it('asks nothing until a refusal ends, and reads the plan name once an hour', async () => {
    login('tok-ok', Date.now() + 48 * 3_600_000, { subscriptionType: 'pro' });
    let refuse = false;
    const fetchImpl = vi.fn(async (url: string) =>
      url.endsWith('/profile')
        ? new Response(JSON.stringify({ organization: { plan_display_name: 'Ultra' } }))
        : refuse
          ? new Response('', { status: 429, headers: { 'retry-after': '1800' } })
          : new Response(JSON.stringify({ five_hour: { utilization: 42, resets_at: '2027-11-30T08:00:00Z' } }))
    );
    const state = {};
    const read = () => readClaudePlanUsage(fetchImpl as unknown as typeof fetch, state);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      await read();
      expect(await read()).toMatchObject({ planName: 'Ultra', usage: { fiveHour: { usedPercentage: 42 } } });
      expect(fetchImpl).toHaveBeenCalledTimes(3); // 2 usage, 1 profile
      refuse = true;
      await read();
      expect(await read()).toEqual({ planName: 'Ultra', usage: null });
      expect(fetchImpl).toHaveBeenCalledTimes(4);
      refuse = false;
      clock.mockReturnValue(start + 1_801_000);
      expect((await read()).usage).not.toBeNull();
      clock.mockReturnValue(start + 3_601_000);
      await read();
      expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith('/profile'))).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('waits a while after a refusal that says zero seconds', async () => {
    login('tok-ok', Date.now() + 3_600_000);
    const fetchImpl = vi.fn(async () => new Response('', { status: 429, headers: { 'retry-after': '0' } }));
    const state = {};
    await readClaudePlanUsage(fetchImpl as unknown as typeof fetch, state);
    fetchImpl.mockClear();
    await readClaudePlanUsage(fetchImpl as unknown as typeof fetch, state);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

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
