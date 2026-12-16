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

import type { AntigravityPlanUsage } from '../utils/antigravity-plan-usage.js';

type PlanUsageSnapshot = Record<string, unknown> & { updatedAt?: number };
let latest: PlanUsageSnapshot | null = null;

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
  return setLatestPlanUsage({
    ...value,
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
