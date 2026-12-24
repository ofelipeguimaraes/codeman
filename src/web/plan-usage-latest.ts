/**
 * @fileoverview Process-wide last-known plan-usage telemetry (account-global).
 *
 * The Claude status-telemetry route and the host provider polls merge their latest
 * values here. The SSE init snapshot (`getLightState`) replays the combined
 * value so the header "Plan Usage Limits" chip shows immediately on a fresh
 * page load / SSE reconnect — before either source emits another sample, and
 * without relying on per-browser localStorage.
 *
 * Null until the first telemetry of the process; cleared naturally on restart.
 *
 * @module plan-usage-latest
 */

import type { AntigravityPlanUsage, UsageWindow } from '../usage-telemetry.js';

type PlanUsageSnapshot = Record<string, unknown> & { updatedAt?: number };
let latest: PlanUsageSnapshot | null = null;

/** Reset times of one window differ by moments between sources. */
const SAME_WINDOW_MS = 5 * 60_000;

/**
 * A statusline repeats the numbers of its session's last answer, however long ago that was. Usage only
 * grows until the reset, so of two reports of one window the higher is the newer.
 */
function newerWindow(known: UsageWindow | undefined, reported: UsageWindow | undefined): UsageWindow | undefined {
  if (!known || known.resetAt <= Date.now()) return reported;
  if (!reported) return known;
  const later = reported.resetAt - known.resetAt;
  if (Math.abs(later) <= SAME_WINDOW_MS) return reported.usedPercentage >= known.usedPercentage ? reported : known;
  return later > 0 ? reported : known;
}

export function setLatestPlanUsage(value: Record<string, unknown>): Record<string, unknown> {
  // Replace the Claude windows and retain the other providers.
  const codex = latest?.codex;
  const copilot = latest?.copilot;
  const antigravity = latest?.antigravity;
  latest = {
    ...value,
    updatedAt: Date.now(),
    ...(codex !== undefined ? { codex } : {}),
    ...(copilot !== undefined ? { copilot } : {}),
    ...(antigravity !== undefined ? { antigravity } : {}),
  };
  return latest;
}

export function setLatestStatusLinePlanUsage(value: Record<string, unknown>): Record<string, unknown> {
  // The poll owns the Claude plan name and Fable window. Statusline reports update the general windows.
  const { fableWeekly, planName } = latest ?? {};
  const window = (key: 'fiveHour' | 'sevenDay') => {
    const newer = newerWindow(latest?.[key] as UsageWindow | undefined, value[key] as UsageWindow | undefined);
    return newer ? { [key]: newer } : {};
  };
  return setLatestPlanUsage({
    ...value,
    ...window('fiveHour'),
    ...window('sevenDay'),
    ...(fableWeekly !== undefined ? { fableWeekly } : {}),
    ...(planName !== undefined ? { planName } : {}),
  });
}

/** Update the Claude plan on its own without replacing quotas or advancing their freshness. */
export function setLatestClaudePlanName(planName: string | undefined): PlanUsageSnapshot | null {
  if (latest?.planName === planName) return null;
  latest = { ...latest, planName };
  return latest;
}

export function setLatestCodexPlanUsage(value: object | null): Record<string, unknown> {
  return setLatestProviderUsage('codex', value);
}

export function setLatestCopilotPlanUsage(value: object | null): Record<string, unknown> {
  return setLatestProviderUsage('copilot', value);
}

export function setLatestAntigravityPlanUsage(value: AntigravityPlanUsage | null): Record<string, unknown> {
  return setLatestProviderUsage('antigravity', value);
}

function setLatestProviderUsage(provider: 'codex' | 'copilot' | 'antigravity', value: object | null) {
  latest = { ...(latest ?? {}), [provider]: value, ...(value ? { updatedAt: Date.now() } : {}) };
  return latest;
}

export function getLatestPlanUsage(): PlanUsageSnapshot | null {
  return latest;
}
