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
 * Code renews it. A refusal (429) is respected until the time given, and the plan name, which hardly ever
 * changes, is read once an hour. Only normalized quota windows and the plan name reach the chip.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { claudeCredentialsPath, parseClaudeCredentials, type ClaudeOAuthCredentials } from './claude-credentials.js';
import type { StatusTelemetry, UsageWindow } from './usage-telemetry.js';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const PROFILE_TTL_MS = 60 * 60_000;
/** When a refusal does not say how long: reads seconds apart get a 429 with `retry-after: 0` (measured 2026-12-24). */
const DEFAULT_REFUSAL_MS = 5 * 60_000;
const MAX_REFUSAL_MS = 24 * 60 * 60_000;
const KEYCHAIN_SERVICE = 'Claude Code-credentials';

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

async function readClaudeLogin(): Promise<ClaudeOAuthCredentials | null> {
  let login: ClaudeOAuthCredentials | null = null;
  try {
    login = parseClaudeCredentials(await readFile(claudeCredentialsPath(), 'utf8'), Date.now());
  } catch {
    login = null;
  }
  if ((!login || login.status === 'malformed') && process.platform === 'darwin') {
    const raw = await readKeychain();
    login = raw ? parseClaudeCredentials(raw, Date.now()) : null;
  }
  return login;
}

function claudePlanName({
  subscriptionType,
  rateLimitTier,
}: Pick<ClaudeOAuthCredentials, 'subscriptionType' | 'rateLimitTier'>): string | undefined {
  switch (subscriptionType) {
    case 'max':
      if (rateLimitTier === 'default_claude_max_5x') return 'Max 5x';
      if (rateLimitTier === 'default_claude_max_20x') return 'Max 20x';
      return 'Max';
    case 'pro':
      return 'Pro';
    case 'team':
      return 'Team';
    case 'enterprise':
      return 'Enterprise';
    case 'free':
      return 'Free';
    default:
      return undefined;
  }
}

/** What one reader remembers between reads; the server keeps one for its lifetime. */
export interface ClaudeUsageState {
  refusedUntil?: number;
  profile?: { token: string; planName: string; at: number };
}

function noteRefusal(res: Response, state: ClaudeUsageState): void {
  if (res.status !== 429) return;
  const header = res.headers.get('retry-after') ?? '';
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  const wait = Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_REFUSAL_MS) : DEFAULT_REFUSAL_MS;
  state.refusedUntil = Math.max(state.refusedUntil ?? 0, Date.now() + wait);
}

/** A login's cached tier can lag behind upgrades; prefer the current account profile. */
async function readProfilePlanName(
  fetchImpl: typeof fetch,
  init: RequestInit,
  state: ClaudeUsageState
): Promise<string | undefined> {
  try {
    const res = await fetchImpl(PROFILE_URL, init);
    noteRefusal(res, state);
    if (!res.ok) return undefined;
    const profile = (await res.json()) as {
      organization?: { plan_display_name?: unknown; organization_type?: unknown; rate_limit_tier?: unknown };
    } | null;
    const org = profile?.organization;
    const display = org?.plan_display_name;
    if (typeof display === 'string' && display.trim()) return display.trim().slice(0, 60);
    return claudePlanName({
      subscriptionType:
        typeof org?.organization_type === 'string' ? org.organization_type.replace(/^claude_/, '') : undefined,
      rateLimitTier: typeof org?.rate_limit_tier === 'string' ? org.rate_limit_tier : undefined,
    });
  } catch {
    return undefined;
  }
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

/** Read the plan from Claude's login even when its usage endpoint is temporarily unavailable. */
export async function readClaudePlanUsage(
  fetchImpl: typeof fetch = fetch,
  state: ClaudeUsageState = {}
): Promise<{ planName: string | undefined; usage: StatusTelemetry | null }> {
  const login = await readClaudeLogin();
  let planName = login ? claudePlanName(login) : undefined;
  let usage: StatusTelemetry | null = null;
  if (!login?.accessToken) return { planName, usage };
  const known = state.profile?.token === login.accessToken ? state.profile : undefined;
  if ((state.refusedUntil ?? 0) > Date.now()) return { planName: known?.planName ?? planName, usage };
  const init = {
    headers: { Authorization: `Bearer ${login.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
    signal: AbortSignal.timeout(15_000),
  };
  const fresh = known && Date.now() - known.at < PROFILE_TTL_MS;
  const profilePlanName = fresh ? undefined : readProfilePlanName(fetchImpl, init, state);
  try {
    const res = await fetchImpl(USAGE_URL, init);
    noteRefusal(res, state);
    if (res.ok) usage = parseClaudeUsage(await res.json());
  } catch {
    // An existing quota can still be updated by the statusline or the next account poll.
  }
  const read = await profilePlanName;
  if (read) state.profile = { token: login.accessToken, planName: read, at: Date.now() };
  planName = read ?? known?.planName ?? planName;
  return { planName, usage };
}
