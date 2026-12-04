/**
 * Verifies that web-push payloads include the `hostTitle` prefix so
 * service-worker OS notifications can tell Codeman instances apart. In this
 * fork the prefix is the configured display name ("codeman" when none).
 *
 * The in-page Notification path (notification-manager.js) prefixes with
 * `${originalTitle}: ${title}` reading from `document.title`. The service
 * worker has no access to document.title, so the server must ship the
 * prefix in the push payload itself.
 *
 * Strategy: mock the `web-push` module, instantiate WebServer (no port
 * binding — start() is never called), stub the push store with one fake
 * subscription, then call the private sendPushNotifications and inspect
 * the JSON payload handed to webpush.sendNotification.
 *
 * Port: N/A (no server start)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.mock is hoisted to the top of the file, so factory captures must use
// vi.hoisted() to be initialized before the mocked import is evaluated.
const { sendNotification, setVapidDetails, generateVAPIDKeys } = vi.hoisted(() => ({
  sendNotification: vi.fn(async () => undefined),
  setVapidDetails: vi.fn(),
  generateVAPIDKeys: vi.fn(() => ({
    publicKey: 'test-public-key',
    privateKey: 'test-private-key',
  })),
}));

vi.mock('web-push', () => ({
  default: { sendNotification, setVapidDetails, generateVAPIDKeys },
}));

import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebServer } from '../src/web/server.js';

interface PushPayload {
  title: string;
  hostTitle?: string;
  body: string;
  tag: string;
  sessionId: string;
  urgency: string;
  actions?: Array<{ action: string; title: string }>;
}

function makeServerWithHost(host: string): WebServer {
  // Constructor only assigns fields — no network/disk activity until start().
  // 4th arg is the bind host; the title hostname is the 5th arg.
  const server = new WebServer(0, false, true, '127.0.0.1', host);
  // Stub push store: one subscription with all events enabled.
  const fakeSub = {
    endpoint: 'https://push.example.com/abc',
    keys: { p256dh: 'k1', auth: 'k2' },
    pushPreferences: {} as Record<string, boolean>,
  };
  const stubStore = {
    getAll: () => [fakeSub],
    getVapidKeys: () => ({ publicKey: 'pub', privateKey: 'priv', generatedAt: 0 }),
    removeByEndpoint: vi.fn(),
  };
  (server as unknown as { pushStore: typeof stubStore }).pushStore = stubStore;
  return server;
}

function lastPayload(): PushPayload {
  expect(sendNotification).toHaveBeenCalled();
  const call = sendNotification.mock.calls[sendNotification.mock.calls.length - 1];
  return JSON.parse(call[1] as string) as PushPayload;
}

describe('push payload hostTitle (Web Push hostname plumbing)', () => {
  beforeEach(() => {
    sendNotification.mockClear();
    setVapidDetails.mockClear();
  });

  type Pushes = { sendPushNotifications: (e: string, d: Record<string, unknown>) => Promise<void> };

  // Fork change: the prefix is the configured display name ("codeman" when none), never
  // `codeman:<host>`; --title-hostname still parses but no longer reaches the title.
  it('ships hostTitle = "codeman" when no display name is configured, whatever the hostname', async () => {
    const server = makeServerWithHost('laptop');
    await (server as unknown as Pushes).sendPushNotifications('hook:idle_prompt', {
      sessionId: 's-1',
      sessionName: 'mysession',
    });

    const payload = lastPayload();
    expect(payload.hostTitle).toBe('codeman');
    // The bare event title is preserved separately so the SW can compose them.
    expect(payload.title).toBe('Waiting for Input');
  });

  it('ships the configured display name once the page has rendered it', async () => {
    const prev = process.env.CODEMAN_DATA_DIR;
    process.env.CODEMAN_DATA_DIR = mkdtempSync(join(tmpdir(), 'codeman-push-title-'));
    try {
      writeFileSync(join(process.env.CODEMAN_DATA_DIR, 'settings.json'), JSON.stringify({ displayName: 'VPS' }));
      const server = makeServerWithHost('host-a');
      await (server as unknown as { renderIndexHtml: () => Promise<string> }).renderIndexHtml();
      await (server as unknown as Pushes).sendPushNotifications('hook:permission_prompt', {
        sessionId: 's-2',
        sessionName: 'sess',
        tool_name: 'Bash',
      });
      const payload = lastPayload();
      expect(payload.hostTitle).toBe('VPS');
      expect(payload.title).toBe('Permission Required');
    } finally {
      if (prev === undefined) delete process.env.CODEMAN_DATA_DIR;
      else process.env.CODEMAN_DATA_DIR = prev;
    }
  });

  it('two instances on different hostnames ship the same default prefix', async () => {
    const a = makeServerWithHost('host-a');
    const b = makeServerWithHost('host-b');
    await (a as unknown as Pushes).sendPushNotifications('hook:stop', { sessionId: 's-a', sessionName: 'A' });
    await (b as unknown as Pushes).sendPushNotifications('hook:stop', { sessionId: 's-b', sessionName: 'B' });

    expect(sendNotification).toHaveBeenCalledTimes(2);
    const first = JSON.parse(sendNotification.mock.calls[0][1] as string) as PushPayload;
    const second = JSON.parse(sendNotification.mock.calls[1][1] as string) as PushPayload;
    expect(first.hostTitle).toBe('codeman');
    expect(second.hostTitle).toBe('codeman');
  });
});

// ─── SW display-title formatting ─────────────────────────────────────────
// The SW logic at sw.js:130 composes the OS notification title from the
// payload. It's a 3-line conditional we mirror here so any future change
// (e.g. swapping the separator) shows up in this test instead of being
// caught only by users running multiple Codeman instances.

function computeSwDisplayTitle(payload: { title?: string; hostTitle?: string }): string {
  const { title, hostTitle } = payload;
  return hostTitle && title ? `${hostTitle}: ${title}` : title || hostTitle || 'Codeman';
}

describe('service worker displayTitle composition (mirrors sw.js)', () => {
  it('joins host and title with ": " when both present', () => {
    expect(computeSwDisplayTitle({ hostTitle: 'codeman:laptop', title: 'Permission Required' })).toBe(
      'codeman:laptop: Permission Required'
    );
  });

  it('falls back to bare title when hostTitle is missing (older server)', () => {
    expect(computeSwDisplayTitle({ title: 'Permission Required' })).toBe('Permission Required');
  });

  it('falls back to hostTitle alone when title is missing', () => {
    expect(computeSwDisplayTitle({ hostTitle: 'codeman:laptop' })).toBe('codeman:laptop');
  });

  it('defaults to "Codeman" when both missing', () => {
    expect(computeSwDisplayTitle({})).toBe('Codeman');
  });
});

// ─── Approvals Inbox gating ──────────────────────────────────────────────
// The Approve/Deny action buttons answer through the Approvals Inbox, so the
// payload ships them (and the approvalId they act on) only when the OPT-IN
// `approvalsInboxEnabled` setting is on. Pre-inbox these buttons rendered and
// did nothing; with the feature off they must not render at all.

interface ApprovalAwarePayload extends PushPayload {
  approvalId?: string;
}

function setSettings(server: WebServer, settings: Record<string, unknown>): void {
  (server as unknown as { readSettings: () => Promise<Record<string, unknown>> }).readSettings = async () => settings;
}

async function sendPermissionPush(server: WebServer): Promise<ApprovalAwarePayload> {
  await (
    server as unknown as {
      sendPushNotifications: (e: string, d: Record<string, unknown>) => Promise<void>;
    }
  ).sendPushNotifications('hook:permission_prompt', {
    sessionId: 's-gate',
    sessionName: 'sess',
    tool_name: 'Bash',
    approvalId: 's-gate:1',
  });
  return lastPayload() as ApprovalAwarePayload;
}

describe('push payload Approvals Inbox gating', () => {
  beforeEach(() => {
    sendNotification.mockClear();
  });

  it('strips actions and approvalId when the setting is off (the default)', async () => {
    const server = makeServerWithHost('gate-off');
    setSettings(server, {});
    const payload = await sendPermissionPush(server);
    expect(payload.actions).toBeUndefined();
    expect(payload.approvalId).toBeUndefined();
    // The notification itself still goes out; only the inbox parts are gated.
    expect(payload.title).toBe('Permission Required');
  });

  it('ships Approve/Deny actions and the approvalId when the setting is on', async () => {
    const server = makeServerWithHost('gate-on');
    setSettings(server, { approvalsInboxEnabled: true });
    const payload = await sendPermissionPush(server);
    expect(payload.actions).toEqual([
      { action: 'approve', title: 'Approve' },
      { action: 'deny', title: 'Deny' },
    ]);
    expect(payload.approvalId).toBe('s-gate:1');
  });


  it('ships no Approve/Deny actions when the inbox is on but approvalId is absent', async () => {
    // Supervised-hook CLIs omit approvalId upstream so buttons cannot answer.
    const server = makeServerWithHost('gate-no-id');
    setSettings(server, { approvalsInboxEnabled: true });
    await (
      server as unknown as {
        sendPushNotifications: (e: string, d: Record<string, unknown>) => Promise<void>;
      }
    ).sendPushNotifications('hook:permission_prompt', {
      sessionId: 's-gate',
      sessionName: 'sess',
      tool_name: 'Bash',
      // deliberately no approvalId
    });
    const payload = lastPayload() as ApprovalAwarePayload;
    expect(payload.actions).toBeUndefined();
    expect(payload.approvalId).toBeUndefined();
    expect(payload.title).toBe('Permission Required');
  });

  it('an explicit false behaves like the default (only true enables)', async () => {
    const server = makeServerWithHost('gate-false');
    setSettings(server, { approvalsInboxEnabled: false });
    const payload = await sendPermissionPush(server);
    expect(payload.actions).toBeUndefined();
    expect(payload.approvalId).toBeUndefined();
  });
});
