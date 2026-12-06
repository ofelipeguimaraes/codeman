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

let latest: Record<string, unknown> | null = null;

export function setLatestPlanUsage(value: Record<string, unknown>): Record<string, unknown> {
  // Replace the Claude windows and retain the other providers.
  const codex = latest?.codex;
  const copilot = latest?.copilot;
  const antigravity = latest?.antigravity;
  latest = {
    ...value,
    ...(codex !== undefined ? { codex } : {}),
    ...(copilot !== undefined ? { copilot } : {}),
    ...(antigravity !== undefined ? { antigravity } : {}),
  };
  return latest;
}

export function setLatestStatusLinePlanUsage(value: Record<string, unknown>): Record<string, unknown> {
  // The statusline reports the general Claude windows. The poll owns Fable and can clear it.
  const fableWeekly = latest?.fableWeekly;
  return setLatestPlanUsage({ ...value, ...(fableWeekly !== undefined ? { fableWeekly } : {}) });
}

export function setLatestCodexPlanUsage(value: object | null): Record<string, unknown> {
  latest = { ...(latest ?? {}), codex: value };
  return latest;
}

export function setLatestCopilotPlanUsage(value: object | null): Record<string, unknown> {
  latest = { ...(latest ?? {}), copilot: value };
  return latest;
}

export function setLatestAntigravityPlanUsage(value: AntigravityPlanUsage | null): Record<string, unknown> {
  latest = { ...(latest ?? {}), antigravity: value };
  return latest;
}

export function getLatestPlanUsage(): Record<string, unknown> | null {
  return latest;
}
