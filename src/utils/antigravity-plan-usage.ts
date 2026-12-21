/**
 * @fileoverview Antigravity's plan usage (the 5-hour and weekly limits of each model group), for the
 * header plan-usage chip.
 *
 * Prefer the native CLI report when available. For older CLIs and app-only installs, ask a
 * running Antigravity language server, which already holds a live
 * sign-in: every hub (the Antigravity app or editor extension, `agy --hub`) registers itself as
 * `~/.gemini/<appDataDir>/daemon/hub_<port>.json` with `{ pid, httpPort, csrfToken }`, and answers
 * `LanguageServerService/RetrieveUserQuotaSummary` (Connect JSON) on loopback, the same snapshot the
 * app's own usage view shows.
 *
 * Read-only, best-effort and silent: no live hub, a refused request or a changed shape yields `null`
 * and the chip simply has no Antigravity rows. Codeman's own request never leaves this machine: it goes
 * to 127.0.0.1 only (`redirect: 'error'`), and the hub's CSRF token is never logged, stored or broadcast.
 * How the hub gets the numbers it returns is up to Antigravity.
 *
 * @module utils/antigravity-plan-usage
 */

import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getCli } from '../config/cli-registry/registry.js';
import { readPlanUsageTelemetryEnabled } from '../hooks-config.js';
import { resolveAntigravityBinaryPath } from './antigravity-cli-resolver.js';
import { parseAntigravityQuotaSummary, type AntigravityPlanUsage } from '../usage-telemetry.js';

export const ANTIGRAVITY_QUOTA_RPC_PATH = '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';
const REQUEST_TIMEOUT_MS = 5_000;
/** Hubs leave their file behind when they exit, so a long-lived install collects dozens; bound the scan. */
const MAX_APP_DATA_DIRS = 16;
const MAX_HUB_FILES_PER_DIR = 1024;
const MAX_HUB_FILE_BYTES = 4096;
/** Newest first; a dead or refusing hub falls through to the next, up to this many. */
const MAX_HUBS_TRIED = 3;
const HUB_FILE_RE = /^hub_\d{1,5}\.json$/;

/** One live Antigravity language server, as its daemon file describes it. */
export interface AntigravityHub {
  pid: number;
  httpPort: number;
  csrfToken: string;
}

/** Signal 0 checks for a process owned by this user; EPERM means another account reused the pid. */
function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parseHubFile(raw: string): AntigravityHub | null {
  try {
    const value = JSON.parse(raw) as { pid?: unknown; httpPort?: unknown; csrfToken?: unknown };
    const { pid, httpPort, csrfToken } = value ?? {};
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
    if (typeof httpPort !== 'number' || !Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65_535) return null;
    // The token goes out as a header value: printable ASCII only.
    if (typeof csrfToken !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(csrfToken)) return null;
    return { pid, httpPort, csrfToken };
  } catch {
    return null;
  }
}

export interface FindAntigravityHubsOptions {
  /** Antigravity's data root; defaults to `~/.gemini`. */
  geminiDir?: string;
  /** Injectable for tests. */
  isAlive?: (pid: number) => boolean;
}

/**
 * Every live hub on this host, most recently registered first. Reads only small files under
 * `<geminiDir>/<appDataDir>/daemon/`; spawns nothing.
 */
export async function findAntigravityHubs(opts: FindAntigravityHubsOptions = {}): Promise<AntigravityHub[]> {
  const root = opts.geminiDir ?? join(homedir(), '.gemini');
  const isAlive = opts.isAlive ?? defaultIsAlive;
  let appDataDirs: string[];
  try {
    appDataDirs = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const candidates: Array<{ file: string; mtimeMs: number }> = [];
  let scannedDaemonDirs = 0;
  for (const appDataDir of appDataDirs) {
    const daemonDir = join(root, appDataDir, 'daemon');
    let names: string[];
    try {
      names = (await readdir(daemonDir)).filter((name) => HUB_FILE_RE.test(name)).slice(0, MAX_HUB_FILES_PER_DIR);
    } catch {
      continue;
    }
    scannedDaemonDirs++;
    for (const name of names) {
      const file = join(daemonDir, name);
      try {
        const info = await stat(file);
        if (!info.isFile() || info.size > MAX_HUB_FILE_BYTES) continue;
        candidates.push({ file, mtimeMs: info.mtimeMs });
      } catch {
        /* vanished between readdir and stat, or unreadable: skip it */
      }
    }
    if (scannedDaemonDirs >= MAX_APP_DATA_DIRS) break;
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const found: AntigravityHub[] = [];
  for (const { file } of candidates) {
    try {
      const hub = parseHubFile(await readFile(file, 'utf8'));
      if (hub && isAlive(hub.pid)) {
        found.push(hub);
        if (found.length >= MAX_HUBS_TRIED) break;
      }
    } catch {
      /* vanished between stat and read, or unreadable: skip it */
    }
  }
  return found;
}

export interface ReadAntigravityPlanUsageOptions {
  /** Injectable for tests. */
  fetchFn?: typeof fetch;
}

/** The quota summary from the first hub that answers, or null when none does. */
export async function readAntigravityPlanUsage(
  hubs: AntigravityHub[],
  opts: ReadAntigravityPlanUsageOptions = {}
): Promise<AntigravityPlanUsage | null> {
  const doFetch = opts.fetchFn ?? fetch;
  for (const hub of hubs.slice(0, MAX_HUBS_TRIED)) {
    try {
      const response = await doFetch(`http://127.0.0.1:${hub.httpPort}${ANTIGRAVITY_QUOTA_RPC_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'X-Codeium-Csrf-Token': hub.csrfToken,
        },
        body: '{}',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) continue;
      const usage = parseAntigravityQuotaSummary(await response.json());
      if (usage) return usage;
    } catch {
      /* refused (a stale file whose pid was reused), timed out, or not JSON: try the next hub */
    }
  }
  return null;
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
async function readNativeAntigravityPlanUsage(): Promise<AntigravityPlanUsage | null> {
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

export interface AntigravityPlanUsageGates {
  /** `showPlanUsageLimits` as the server reads it (`readPlanUsageTelemetryEnabled()`: absent = on). */
  planUsageEnabled: () => Promise<boolean>;
  /** `findAntigravityHubs()`: a directory scan, nothing spawned. */
  readCli?: () => Promise<AntigravityPlanUsage | null>;
  findHubs: () => Promise<AntigravityHub[]>;
  read: (hubs: AntigravityHub[]) => Promise<AntigravityPlanUsage | null>;
}

/**
 * Read one account snapshot, preferring the CLI and falling back to a live hub.
 * Nothing is read while Plan Usage Limits is off.
 */
export async function readAntigravityPlanUsageIfEnabled(
  gates: AntigravityPlanUsageGates
): Promise<AntigravityPlanUsage | null> {
  if (!(await gates.planUsageEnabled())) return null;
  const cliUsage = await gates.readCli?.();
  if (cliUsage) return cliUsage;
  const hubs = await gates.findHubs();
  if (!hubs.length) return null;
  return gates.read(hubs);
}

/** Read the host account through the installed CLI or a live local hub. */
export function readHostAntigravityPlanUsage(): Promise<AntigravityPlanUsage | null> {
  return readAntigravityPlanUsageIfEnabled({
    planUsageEnabled: async () => !!getCli('antigravity')?.enabled && (await readPlanUsageTelemetryEnabled()),
    readCli: readNativeAntigravityPlanUsage,
    findHubs: findAntigravityHubs,
    read: readAntigravityPlanUsage,
  });
}
