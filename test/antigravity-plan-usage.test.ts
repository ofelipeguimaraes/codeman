import { describe, expect, it } from 'vitest';
import { parseAntigravityPlanUsage } from '../src/utils/antigravity-plan-usage.js';

const reset = '2026-12-06T06:25:37Z';
const envelope = (...buckets: unknown[]) => ({ command: { name: 'usage', data: { groups: [{ buckets }] } } });

describe('Antigravity plan usage', () => {
  it('converts the native remaining fractions into separate used quotas', () => {
    expect(
      parseAntigravityPlanUsage(
        envelope(
          { id: 'gemini-5h', remaining_fraction: 0.75, reset_time: reset },
          { id: 'gemini-weekly', remaining_fraction: 0.5, reset_time: reset },
          { id: '3p-5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          { id: '3p-weekly', remaining_fraction: 0, reset_time: reset }
        )
      )
    ).toEqual({
      gemini: {
        fiveHour: { usedPercentage: 25, resetAt: Date.parse(reset) },
        sevenDay: { usedPercentage: 50, resetAt: Date.parse(reset) },
      },
      thirdParty: {
        fiveHour: { usedPercentage: 0, resetAt: 0 },
        sevenDay: { usedPercentage: 100, resetAt: Date.parse(reset) },
      },
    });
  });

  it('omits unsupported, missing and malformed quotas', () => {
    expect(parseAntigravityPlanUsage(null)).toBeNull();
    expect(parseAntigravityPlanUsage({ usage: { total_tokens: 0 } })).toBeNull();
    expect(
      parseAntigravityPlanUsage(
        envelope(
          { id: 'gemini-5h', remaining_fraction: -0.5 },
          { id: 'gemini-weekly', remaining_fraction: null },
          { id: '3p-weekly', remaining_fraction: '1' },
          { id: 'unknown-5h', remaining_fraction: 1 }
        )
      )
    ).toBeNull();
    expect(parseAntigravityPlanUsage(envelope({ id: 'gemini-weekly', remaining_fraction: 1 }))).toEqual({
      gemini: { sevenDay: { usedPercentage: 0, resetAt: 0 } },
    });
  });
});
