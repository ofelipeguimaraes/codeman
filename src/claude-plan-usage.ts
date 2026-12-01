/**
 * @fileoverview Claude plan usage read straight from Anthropic, host-scoped and read-only.
 *
 * Upstream only learns the Claude 5-hour and weekly limits from the
 * statusline of a Claude Code session running under this Codeman, so the header chip froze
 * whenever no Claude session was active here (usage from other machines or claude.ai never
 * showed up). This polls the same endpoint Claude Code's own `/usage` reads, with the OAuth
 * login Claude Code already keeps on this machine:
 *   - Linux and others: `$CLAUDE_CONFIG_DIR/.credentials.json` (default `~/.claude`)
 *   - macOS: the login Keychain item "Claude Code-credentials" (read with `security`, the
 *     same tool Claude Code uses, so no permission dialog appears)
 *
 * It never refreshes or rewrites the login: an expired token just skips the poll until Claude
 * Code renews it. Only normalized quota windows reach the plan-usage chip.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { StatusTelemetry, UsageWindow } from './usage-telemetry.js';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const KEYCHAIN_SERVICE = 'Claude Code-credentials';

interface OAuthLogin {
  accessToken?: string;
  expiresAt?: number;
}

function loginFrom(raw: string): OAuthLogin | null {
  try {
    const parsed = JSON.parse(raw) as { claudeAiOauth?: OAuthLogin };
    return parsed?.claudeAiOauth ?? null;
  } catch {
    return null;
  }
}

function readKeychain(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'security',
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'],
      { timeout: 10_000, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(err ? null : String(stdout).trim() || null)
    );
  });
}

/** The OAuth access token Claude Code keeps on this host, or null (absent or expired). */
export async function readClaudeAccessToken(platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  let login: OAuthLogin | null = null;
  try {
    login = loginFrom(await readFile(join(configDir, '.credentials.json'), 'utf8'));
  } catch {
    login = null;
  }
  if (!login?.accessToken && platform === 'darwin') {
    const raw = await readKeychain();
    login = raw ? loginFrom(raw) : null;
  }
  if (!login?.accessToken) return null;
  // A minute of margin: an about-to-expire token would only earn a 401.
  if (typeof login.expiresAt === 'number' && login.expiresAt - 60_000 < Date.now()) return null;
  return login.accessToken;
}

interface RawUsageWindow {
  utilization?: number | null;
  resets_at?: string | null;
}

function toWindow(utilization: unknown, resetsAt: unknown): UsageWindow | undefined {
  if (typeof utilization !== 'number' || !Number.isFinite(utilization)) return undefined;
  const resetAt = typeof resetsAt === 'string' ? Date.parse(resetsAt) : NaN;
  if (!Number.isFinite(resetAt) || resetAt <= 0) return undefined;
  return { usedPercentage: Math.min(100, Math.max(0, utilization)), resetAt };
}

interface RawScopedLimit {
  kind?: unknown;
  percent?: unknown;
  resets_at?: unknown;
  scope?: { model?: { display_name?: unknown } };
}

function scopedFableWindow(limits: unknown): UsageWindow | undefined {
  if (!Array.isArray(limits)) return undefined;
  for (const limit of limits as Array<RawScopedLimit | null>) {
    const model = limit?.scope?.model?.display_name;
    if (limit?.kind !== 'weekly_scoped' || typeof model !== 'string' || model.trim().toLowerCase() !== 'fable') {
      continue;
    }
    // The API reports the window even when it is not the currently binding limit.
    const window = toWindow(limit.percent, limit.resets_at);
    if (window) return window;
  }
  return undefined;
}

/** Normalize the endpoint's answer to the chip's telemetry (null when it has no window). */
export function parseClaudeUsage(body: unknown): StatusTelemetry | null {
  const data = body as {
    five_hour?: RawUsageWindow | null;
    seven_day?: RawUsageWindow | null;
    seven_day_fable?: RawUsageWindow | null;
    seven_day_overage_included?: RawUsageWindow | null;
    limits?: unknown;
  } | null;
  const fiveHour = toWindow(data?.five_hour?.utilization, data?.five_hour?.resets_at);
  const sevenDay = toWindow(data?.seven_day?.utilization, data?.seven_day?.resets_at);
  const fableWeekly =
    scopedFableWindow(data?.limits) ??
    toWindow(data?.seven_day_fable?.utilization, data?.seven_day_fable?.resets_at) ??
    toWindow(data?.seven_day_overage_included?.utilization, data?.seven_day_overage_included?.resets_at);
  if (!fiveHour && !sevenDay && !fableWeekly) return null;
  const t: StatusTelemetry = {};
  if (fiveHour) t.fiveHour = fiveHour;
  if (sevenDay) t.sevenDay = sevenDay;
  if (fableWeekly) t.fableWeekly = fableWeekly;
  return t;
}

/** Current Claude plan usage of the login on this host, or null when it cannot be read. */
export async function readClaudePlanUsage(fetchImpl: typeof fetch = fetch): Promise<StatusTelemetry | null> {
  const token = await readClaudeAccessToken();
  if (!token) return null;
  try {
    const res = await fetchImpl(USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    return parseClaudeUsage(await res.json());
  } catch {
    return null;
  }
}
