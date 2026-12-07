import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { getCli } from '../config/cli-registry/registry.js';
import { readPlanUsageTelemetryEnabled } from '../hooks-config.js';
import type { UsageWindow } from '../usage-telemetry.js';
import { resolveAntigravityBinaryPath } from './antigravity-cli-resolver.js';

type QuotaWindows = { fiveHour?: UsageWindow; sevenDay?: UsageWindow };

export interface AntigravityPlanUsage {
  gemini?: QuotaWindows;
  thirdParty?: QuotaWindows;
}

const quotaSlots = {
  'gemini-5h': ['gemini', 'fiveHour'],
  'gemini-weekly': ['gemini', 'sevenDay'],
  '3p-5h': ['thirdParty', 'fiveHour'],
  '3p-weekly': ['thirdParty', 'sevenDay'],
} as const;

/** Project the native usage envelope onto the two shared model quotas. */
export function parseAntigravityPlanUsage(payload: unknown): AntigravityPlanUsage | null {
  const command = (payload as { command?: { name?: unknown; data?: { groups?: unknown } } } | null)?.command;
  if (command?.name !== 'usage' || !Array.isArray(command.data?.groups)) return null;

  const usage: AntigravityPlanUsage = {};
  for (const group of command.data.groups) {
    if (!Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets) {
      const { id, remaining_fraction: remaining, reset_time: reset } = bucket ?? {};
      if (typeof id !== 'string' || !Object.hasOwn(quotaSlots, id)) continue;
      if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;

      const [pool, window] = quotaSlots[id as keyof typeof quotaSlots];
      const resetTime = typeof reset === 'string' ? Date.parse(reset) : NaN;
      (usage[pool] ??= {})[window] = {
        usedPercentage: (1 - remaining) * 100,
        resetAt: Number.isFinite(resetTime) && resetTime > 0 ? resetTime : 0,
        // agy reports a full quota with the Unix epoch when no reset is scheduled.
        ...(resetTime === 0 && remaining === 1 ? { resetScheduled: false } : {}),
      };
    }
  }
  return usage.gemini || usage.thirdParty ? usage : null;
}

const execFileAsync = promisify(execFile);

/** Read the host account via the installed CLI without handling its credentials. */
export async function readAntigravityPlanUsage(): Promise<AntigravityPlanUsage | null> {
  if (!getCli('antigravity')?.enabled || !(await readPlanUsageTelemetryEnabled())) return null;
  const executable = resolveAntigravityBinaryPath();
  if (!executable) return null;

  try {
    const { stdout } = await execFileAsync(executable, ['usage', '--json'], {
      cwd: homedir(),
      timeout: 20_000,
      maxBuffer: 128 * 1024,
      windowsHide: true,
    });
    return parseAntigravityPlanUsage(JSON.parse(stdout));
  } catch {
    // Older CLIs, unauthenticated accounts and network failures have no readable quota.
    return null;
  }
}
