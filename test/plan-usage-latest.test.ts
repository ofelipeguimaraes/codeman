/** @fileoverview Merging Claude status-line usage with polled Codex, Copilot and Antigravity usage. */

import { expect, it, vi } from 'vitest';
import * as latestModule from '../src/web/plan-usage-latest.js';

it('preserves the Codex row when a later Claude status-line sample arrives', () => {
  const module = latestModule as Record<string, unknown>;
  expect(module.setLatestCodexPlanUsage).toBeTypeOf('function');
  const setCodex = module.setLatestCodexPlanUsage as (value: unknown) => unknown;
  const setClaude = module.setLatestPlanUsage as (value: Record<string, unknown>) => unknown;

  setCodex({ sevenDay: { usedPercentage: 40, resetAt: 3000 } });
  expect(setClaude({ sessionId: 's1', fiveHour: { usedPercentage: 97, resetAt: 1000 } })).toMatchObject({
    sessionId: 's1',
    updatedAt: expect.any(Number),
    fiveHour: { usedPercentage: 97, resetAt: 1000 },
    codex: { sevenDay: { usedPercentage: 40, resetAt: 3000 } },
  });
});

it('retains the polled Claude plan across status-line updates until the next account poll', () => {
  const quota = { sevenDay: { usedPercentage: 40, resetAt: 3000 } };
  latestModule.setLatestPlanUsage({ ...quota, planName: 'Max 5x' });

  expect(latestModule.setLatestStatusLinePlanUsage(quota)).toMatchObject({ ...quota, planName: 'Max 5x' });
  latestModule.setLatestPlanUsage(quota);
  expect(latestModule.setLatestStatusLinePlanUsage(quota)).not.toHaveProperty('planName');
});

it('updates the Claude plan without advancing the freshness of existing quotas', () => {
  const quota = { sevenDay: { usedPercentage: 40, resetAt: 3000 } };
  const { updatedAt } = latestModule.setLatestPlanUsage(quota);
  expect(latestModule.setLatestClaudePlanName('Pro')).toMatchObject({ ...quota, updatedAt, planName: 'Pro' });
  expect(latestModule.setLatestClaudePlanName('Pro')).toBeNull();
  expect(latestModule.setLatestClaudePlanName(undefined)).toMatchObject({ ...quota, updatedAt, planName: undefined });
});

it('advances freshness for identical successful readings and retains it when a provider is unavailable', () => {
  const clock = vi.spyOn(Date, 'now');
  try {
    const quota = { sevenDay: { usedPercentage: 40, resetAt: 3000 } };
    clock.mockReturnValue(1000);
    expect(latestModule.setLatestCodexPlanUsage(quota).updatedAt).toBe(1000);
    clock.mockReturnValue(2000);
    expect(latestModule.setLatestCodexPlanUsage(quota).updatedAt).toBe(2000);
    clock.mockReturnValue(3000);
    expect(latestModule.setLatestCodexPlanUsage(null).updatedAt).toBe(2000);
    expect(latestModule.getLatestPlanUsage()?.updatedAt).toBe(2000);
  } finally {
    clock.mockRestore();
  }
});

it('preserves the Copilot row when a later Claude status-line sample arrives', () => {
  const module = latestModule as Record<string, unknown>;
  const setCopilot = module.setLatestCopilotPlanUsage as (value: unknown) => unknown;
  const setClaude = module.setLatestPlanUsage as (value: Record<string, unknown>) => unknown;

  setCopilot({ monthly: { usedPercentage: 12, resetAt: 5000, used: 36, limit: 300 } });
  expect(setClaude({ sessionId: 's2', fiveHour: { usedPercentage: 50, resetAt: 2000 } })).toMatchObject({
    sessionId: 's2',
    fiveHour: { usedPercentage: 50, resetAt: 2000 },
    copilot: { monthly: { usedPercentage: 12, resetAt: 5000, used: 36, limit: 300 } },
  });
});

it('retains the Antigravity quota across other provider updates and clears it independently', () => {
  const antigravity = { gemini: { sevenDay: { usedPercentage: 20, resetAt: 5000 } } };
  latestModule.setLatestAntigravityPlanUsage(antigravity);
  latestModule.setLatestCodexPlanUsage({ fiveHour: { usedPercentage: 10, resetAt: 2000 } });
  const claude = { fiveHour: { usedPercentage: 30, resetAt: 3000 } };
  expect(latestModule.setLatestStatusLinePlanUsage(claude)).toMatchObject({ ...claude, antigravity });
  expect(latestModule.setLatestAntigravityPlanUsage(null)).toMatchObject({ ...claude, antigravity: null });
});

it('does not let an idle session put its older numbers over newer ones', () => {
  const reset = Date.now() + 3_600_000;
  const at = (usedPercentage: number, resetAt = reset) => ({ usedPercentage, resetAt });
  latestModule.setLatestPlanUsage({ fiveHour: at(4), sevenDay: at(41) });
  const report = latestModule.setLatestStatusLinePlanUsage;
  expect(report({ sevenDay: at(36) })).toMatchObject({ fiveHour: at(4), sevenDay: at(41) });
  expect(report({ fiveHour: at(97, reset - 5 * 3_600_000) })).toMatchObject({ fiveHour: at(4) });
  expect(report({ sevenDay: at(43, reset + 1000) })).toMatchObject({ sevenDay: at(43, reset + 1000) });
  expect(report({ fiveHour: at(1, reset + 5 * 3_600_000) })).toMatchObject({ fiveHour: at(1, reset + 5 * 3_600_000) });
});
