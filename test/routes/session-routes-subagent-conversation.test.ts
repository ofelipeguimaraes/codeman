/**
 * @fileoverview GET /api/sessions/:id/subagents/:agentId/conversation: one of the
 * session's Claude Code subagents as the conversation view draws it
 * (reading-pane-agents.js). Its transcript is all sidechain rows, which the
 * session's own reader skips, and only a subagent of THIS session is served.
 *
 * Uses app.inject() with a temporary file; no real ports or user transcripts.
 * Port: N/A
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerSessionRoutes } from '../../src/web/routes/session-routes.js';
import { subagentWatcher, type SubagentInfo } from '../../src/subagent-watcher.js';
import { createMockRouteContext, type MockRouteContext } from '../mocks/index.js';

const row = (type: 'user' | 'assistant', text: string, timestamp: string) => ({
  type,
  isSidechain: true,
  agentId: 'agent-1',
  timestamp,
  message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] },
});

describe('GET /api/sessions/:id/subagents/:agentId/conversation', () => {
  let app: FastifyInstance;
  let ctx: MockRouteContext;
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'codeman-subagent-conv-'));
    file = join(dir, 'agent-agent-1.jsonl');
    writeFileSync(
      file,
      [
        row('user', 'Count the files in /etc', '2026-12-02T10:00:00Z'),
        row('assistant', 'There are 42 files.', '2026-12-02T10:00:05Z'),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')
    );
    app = Fastify({ logger: false });
    ctx = createMockRouteContext();
    registerSessionRoutes(app, ctx);
    await app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function fakeAgent(sessionId: string): SubagentInfo {
    return {
      agentId: 'agent-1',
      sessionId,
      projectHash: 'elsewhere',
      filePath: file,
      startedAt: '2026-12-02T10:00:00Z',
      lastActivityAt: Date.now(),
      status: 'completed',
      toolCallCount: 0,
      entryCount: 2,
      fileSize: 0,
      description: 'Count the files',
    };
  }

  it("serves the session's own subagent, sidechain rows included", async () => {
    const session = ctx._session as typeof ctx._session & { claudeSessionId?: string };
    session.claudeSessionId = 'conv-1';
    vi.spyOn(subagentWatcher, 'getSubagent').mockReturnValue(fakeAgent('conv-1'));
    vi.spyOn(subagentWatcher, 'getSubagentsForSession').mockReturnValue([]);
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/subagents/agent-1/conversation` });
    const body = JSON.parse(res.body);
    expect(body.success).toBe(true);
    expect(body.data.description).toBe('Count the files');
    expect(body.data.messages.map((m: { role: string; text: string }) => [m.role, m.text])).toEqual([
      ['user', 'Count the files in /etc'],
      ['assistant', 'There are 42 files.'],
    ]);
  });

  it("refuses another session's subagent", async () => {
    const session = ctx._session as typeof ctx._session & { claudeSessionId?: string };
    session.claudeSessionId = 'conv-1';
    vi.spyOn(subagentWatcher, 'getSubagent').mockReturnValue(fakeAgent('someone-else'));
    vi.spyOn(subagentWatcher, 'getSubagentsForSession').mockReturnValue([]);
    const res = await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/subagents/agent-1/conversation` });
    const body = JSON.parse(res.body);
    expect(body.success).toBe(false);
    expect(JSON.stringify(body)).not.toContain('42 files');
  });

  it('answers not found for an unknown subagent', async () => {
    vi.spyOn(subagentWatcher, 'getSubagent').mockReturnValue(undefined);
    const res = await app.inject({
      method: 'GET',
      url: `/api/sessions/${ctx._session.id}/subagents/nope/conversation`,
    });
    expect(JSON.parse(res.body).success).toBe(false);
  });
});
