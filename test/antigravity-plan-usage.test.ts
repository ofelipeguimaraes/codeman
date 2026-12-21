/**
 * @fileoverview Antigravity's plan usage for the shared plan-usage chip: the quota-summary parser,
 * the hub discovery and the loopback reader.
 *
 * The fixture is the shape a live Antigravity hub (agy 1.5.19) returned for
 * `LanguageServerService/RetrieveUserQuotaSummary` on a consumer plan: two model groups, each with a
 * `5h` and a `weekly` bucket. The untouched 5-hour bucket of the second group has no `resetTime`.
 */
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAntigravityQuotaSummary, telemetrySignature } from '../src/usage-telemetry.js';
import {
  ANTIGRAVITY_QUOTA_RPC_PATH,
  findAntigravityHubs,
  parseAntigravityPlanUsage,
  readAntigravityPlanUsage,
  readAntigravityPlanUsageIfEnabled,
  type AntigravityHub,
} from '../src/utils/antigravity-plan-usage.js';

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
        fiveHour: { usedPercentage: 0, resetAt: 0, resetScheduled: false },
        sevenDay: { usedPercentage: 100, resetAt: Date.parse(reset) },
      },
    });
  });

  it('distinguishes a full quota with the epoch sentinel from a missing reset', () => {
    const read = (reset_time?: string) =>
      parseAntigravityPlanUsage(envelope({ id: '3p-weekly', remaining_fraction: 1, reset_time }))!.thirdParty!;
    const missing = read();
    const unscheduled = read('1970-01-01T00:00:00Z');

    expect(unscheduled.sevenDay).toEqual({ usedPercentage: 0, resetAt: 0, resetScheduled: false });
    expect(telemetrySignature(unscheduled)).not.toEqual(telemetrySignature(missing));
    expect(read(reset).sevenDay).toEqual({ usedPercentage: 0, resetAt: Date.parse(reset) });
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

const RESPONSE = {
  response: {
    groups: [
      {
        displayName: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
        buckets: [
          {
            bucketId: 'gemini-weekly',
            displayName: 'Weekly Limit Remaining',
            window: 'weekly',
            remainingFraction: 0.25,
            resetTime: '2026-12-08T06:04:01Z',
          },
          {
            bucketId: 'gemini-5h',
            displayName: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: 0.636294,
            resetTime: '2026-12-03T03:04:01Z',
          },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
        buckets: [
          {
            bucketId: '3p-weekly',
            displayName: 'Weekly Limit Remaining',
            window: 'weekly',
            remainingFraction: 0.4478581,
            resetTime: '2026-12-07T05:52:45Z',
          },
          { bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1 },
        ],
      },
    ],
    description: 'Within each group, models share a weekly limit and a 5-hour limit.',
  },
};

describe('parseAntigravityQuotaSummary', () => {
  it('maps each model group to its own 5-hour and weekly windows', () => {
    const usage = parseAntigravityQuotaSummary(RESPONSE);
    expect(usage?.gemini?.sevenDay).toEqual({ usedPercentage: 75, resetAt: Date.parse('2026-12-08T06:04:01Z') });
    expect(usage?.gemini?.fiveHour?.usedPercentage).toBeCloseTo(36.3706, 3);
    expect(usage?.gemini?.fiveHour?.resetAt).toBe(Date.parse('2026-12-03T03:04:01Z'));
    expect(usage?.thirdParty?.sevenDay?.usedPercentage).toBeCloseTo(55.21419, 3);
    // An untouched window reports a full fraction and no reset: 0% used, reset unknown.
    expect(usage?.thirdParty?.fiveHour).toEqual({ usedPercentage: 0, resetAt: 0 });
  });

  it('reads an exhausted bucket (proto3 JSON drops the zero fraction) as 100% used', () => {
    const usage = parseAntigravityQuotaSummary({
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [{ bucketId: 'gemini-5h', window: '5h', resetTime: '2026-12-03T03:04:01Z' }],
          },
        ],
      },
    });
    expect(usage).toEqual({
      gemini: { fiveHour: { usedPercentage: 100, resetAt: Date.parse('2026-12-03T03:04:01Z') } },
    });
  });

  it('skips a bucket with neither a fraction nor a reset, a disabled bucket and an unknown window', () => {
    const usage = parseAntigravityQuotaSummary({
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-5h', window: '5h' },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.5, disabled: true },
              { bucketId: 'gemini-daily', window: 'daily', remainingFraction: 0.5 },
            ],
          },
        ],
      },
    });
    expect(usage).toBeNull();
  });

  it('falls back to the group name when the bucket id is unfamiliar, and ignores unknown groups', () => {
    const usage = parseAntigravityQuotaSummary({
      groups: [
        { displayName: 'Claude and GPT models', buckets: [{ bucketId: 'x', window: '5h', remainingFraction: 0.9 }] },
        { displayName: 'Image models', buckets: [{ bucketId: 'img-5h', window: '5h', remainingFraction: 0.1 }] },
      ],
    });
    expect(usage?.gemini).toBeUndefined();
    expect(usage?.thirdParty?.fiveHour?.usedPercentage).toBeCloseTo(10, 5);
  });

  it('clamps a fraction outside 0..1', () => {
    const usage = parseAntigravityQuotaSummary({
      groups: [{ buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: -0.2 }] }],
    });
    expect(usage?.gemini?.fiveHour?.usedPercentage).toBe(100);
  });

  it('rejects anything it cannot read as a quota summary', () => {
    for (const value of [null, undefined, 'x', 42, [], {}, { response: {} }, { response: { groups: 'no' } }]) {
      expect(parseAntigravityQuotaSummary(value)).toBeNull();
    }
  });

  it('feeds the shared change-detection signature per group', () => {
    const usage = parseAntigravityQuotaSummary(RESPONSE)!;
    expect(telemetrySignature(usage.gemini!)).toBe(
      JSON.stringify([36, Date.parse('2026-12-03T03:04:01Z'), null, 75, Date.parse('2026-12-08T06:04:01Z'), null])
    );
  });
});

describe('findAntigravityHubs', () => {
  let root: string | null = null;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = null;
  });

  function writeHub(appDataDir: string, port: number, body: unknown, mtimeSec?: number) {
    const dir = join(root!, appDataDir, 'daemon');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `hub_${port}.json`);
    writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
    if (mtimeSec !== undefined) utimesSync(file, mtimeSec, mtimeSec);
  }

  it('lists live hubs across app data dirs, newest first, and drops dead or malformed ones', async () => {
    root = mkdtempSync(join(tmpdir(), 'codeman-agy-hubs-'));
    writeHub('antigravity', 1001, { pid: 11, httpPort: 4001, csrfToken: 'tok-a' }, 1_000);
    writeHub('antigravity', 1002, { pid: 12, httpPort: 4002, csrfToken: 'tok-b' }, 3_000);
    writeHub('antigravity-cli', 1003, { pid: 13, httpPort: 4003, csrfToken: 'tok-c' }, 2_000);
    writeHub('antigravity', 1004, { pid: 99, httpPort: 4004, csrfToken: 'tok-dead' }, 4_000);
    writeHub('antigravity', 1005, 'not json');
    writeHub('antigravity', 1006, { pid: 14, httpPort: 70_000, csrfToken: 'tok' });
    writeHub('antigravity', 1007, { pid: 15, httpPort: 4007, csrfToken: 'bad\ntoken' });
    // Not a hub file name: ignored even though it parses.
    writeFileSync(
      join(root, 'antigravity', 'daemon', 'other.json'),
      JSON.stringify({ pid: 16, httpPort: 1, csrfToken: 'x' })
    );

    const hubs = await findAntigravityHubs({ geminiDir: root, isAlive: (pid) => pid !== 99 });
    expect(hubs).toEqual([
      { pid: 12, httpPort: 4002, csrfToken: 'tok-b' },
      { pid: 13, httpPort: 4003, csrfToken: 'tok-c' },
      { pid: 11, httpPort: 4001, csrfToken: 'tok-a' },
    ]);
  });

  it('finds a newer live hub even after more than 64 stale hub files have piled up', async () => {
    root = mkdtempSync(join(tmpdir(), 'codeman-agy-hubs-'));
    for (let i = 0; i < 120; i++) {
      writeHub('antigravity', 2000 + i, { pid: 10_000 + i, httpPort: 5000 + i, csrfToken: `stale-${i}` }, 1_000 + i);
    }
    writeHub('antigravity', 9999, { pid: 42, httpPort: 6000, csrfToken: 'tok-live' }, 5_000);

    const hubs = await findAntigravityHubs({ geminiDir: root, isAlive: (pid) => pid === 42 });
    expect(hubs).toEqual([{ pid: 42, httpPort: 6000, csrfToken: 'tok-live' }]);
  });

  it('ignores non-daemon sibling directories when bounding app data dirs and stops after three live hubs', async () => {
    root = mkdtempSync(join(tmpdir(), 'codeman-agy-hubs-'));
    for (let i = 0; i < 25; i++) {
      mkdirSync(join(root, `gemini-other-${String(i).padStart(2, '0')}`), { recursive: true });
    }
    for (let i = 0; i < 5; i++) {
      writeHub('zzz-antigravity', 3000 + i, { pid: 20 + i, httpPort: 6100 + i, csrfToken: `tok-${i}` }, 1_000 + i);
    }

    const hubs = await findAntigravityHubs({ geminiDir: root, isAlive: () => true });
    expect(hubs).toEqual([
      { pid: 24, httpPort: 6104, csrfToken: 'tok-4' },
      { pid: 23, httpPort: 6103, csrfToken: 'tok-3' },
      { pid: 22, httpPort: 6102, csrfToken: 'tok-2' },
    ]);
  });

  it('answers an empty list when there is no Antigravity data root', async () => {
    expect(
      await findAntigravityHubs({ geminiDir: join(tmpdir(), 'codeman-no-such-gemini-dir'), isAlive: () => true })
    ).toEqual([]);
  });
});

describe('readAntigravityPlanUsage', () => {
  const HUBS: AntigravityHub[] = [
    { pid: 1, httpPort: 4100, csrfToken: 'csrf-one' },
    { pid: 2, httpPort: 4200, csrfToken: 'csrf-two' },
  ];
  const ok = (body: unknown) => ({ ok: true, json: async () => body }) as unknown as Response;

  it('POSTs the Connect RPC to loopback with the hub CSRF token and no redirects', async () => {
    const fetchFn = vi.fn(async () => ok(RESPONSE));
    const usage = await readAntigravityPlanUsage(HUBS, { fetchFn: fetchFn as unknown as typeof fetch });
    expect(usage?.gemini?.sevenDay?.usedPercentage).toBe(75);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`http://127.0.0.1:4100${ANTIGRAVITY_QUOTA_RPC_PATH}`);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.body).toBe('{}');
    expect((init.headers as Record<string, string>)['X-Codeium-Csrf-Token']).toBe('csrf-one');
    expect((init.headers as Record<string, string>)['Connect-Protocol-Version']).toBe('1');
  });

  it('falls through to the next hub when one refuses, errors or answers nothing usable', async () => {
    const fetchFn = vi.fn().mockRejectedValueOnce(new Error('ECONNREFUSED')).mockResolvedValueOnce(ok(RESPONSE));
    const usage = await readAntigravityPlanUsage(HUBS, { fetchFn: fetchFn as unknown as typeof fetch });
    expect(usage?.thirdParty).toBeDefined();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('answers null, never throws, when every hub fails', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, json: async () => ({}) })
      .mockResolvedValueOnce(ok({ unexpected: true }));
    expect(await readAntigravityPlanUsage(HUBS, { fetchFn: fetchFn as unknown as typeof fetch })).toBeNull();
  });

  it('tries at most three hubs', async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ pid: i + 1, httpPort: 5000 + i, csrfToken: `t${i}` }));
    const fetchFn = vi.fn(async () => {
      throw new Error('down');
    });
    expect(await readAntigravityPlanUsage(many, { fetchFn: fetchFn as unknown as typeof fetch })).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('never puts the CSRF token in anything it returns', async () => {
    const fetchFn = vi.fn(async () => ok(RESPONSE));
    const usage = await readAntigravityPlanUsage(HUBS, { fetchFn: fetchFn as unknown as typeof fetch });
    expect(JSON.stringify(usage)).not.toContain('csrf-one');
  });
});

describe('readAntigravityPlanUsageIfEnabled', () => {
  const hub: AntigravityHub = { pid: 1, httpPort: 4100, csrfToken: 't' };

  it('does not read the CLI or discover hubs while Plan Usage Limits is off', async () => {
    const readCli = vi.fn(async () => parseAntigravityQuotaSummary(RESPONSE));
    const findHubs = vi.fn(async () => [hub]);
    const read = vi.fn(async () => null);
    expect(
      await readAntigravityPlanUsageIfEnabled({ planUsageEnabled: async () => false, readCli, findHubs, read })
    ).toBeNull();
    expect(readCli).not.toHaveBeenCalled();
    expect(findHubs).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('uses the native reading when available and falls back to the hub otherwise', async () => {
    const usage = parseAntigravityQuotaSummary(RESPONSE);
    const readCli = vi.fn(async () => usage).mockResolvedValueOnce(usage).mockResolvedValueOnce(null);
    const findHubs = vi.fn(async () => [hub]);
    const read = vi.fn(async () => usage);
    const gates = { planUsageEnabled: async () => true, readCli, findHubs, read };

    expect(await readAntigravityPlanUsageIfEnabled(gates)).toEqual(usage);
    expect(findHubs).not.toHaveBeenCalled();
    expect(await readAntigravityPlanUsageIfEnabled(gates)).toEqual(usage);
    expect(read).toHaveBeenCalledWith([hub]);
  });

  it('sends nothing when no hub is running', async () => {
    const read = vi.fn(async () => null);
    expect(
      await readAntigravityPlanUsageIfEnabled({ planUsageEnabled: async () => true, findHubs: async () => [], read })
    ).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('reads the summary from the discovered hubs once every gate passes', async () => {
    const read = vi.fn(async () => parseAntigravityQuotaSummary(RESPONSE));
    const usage = await readAntigravityPlanUsageIfEnabled({
      planUsageEnabled: async () => true,
      findHubs: async () => [hub],
      read,
    });
    expect(read).toHaveBeenCalledWith([hub]);
    expect(usage?.gemini).toBeDefined();
  });
});
