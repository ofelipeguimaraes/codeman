import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AntigravityTranscriptReader, antigravityLockIds } from '../src/antigravity-transcript.js';

const id = '00000000-0000-4000-8000-000000000001';
const otherId = '00000000-0000-4000-8000-000000000002';
const step = (index: number, type: string, content: string, truncated_fields?: string[]) =>
  JSON.stringify({ step_index: index, type, content, truncated_fields, created_at: '2026-12-08T12:00:00Z' });

describe('Antigravity conversation files', () => {
  it('uses only locks held by an agy process in the requested pane tree', () => {
    const presence = '/logs/presence';
    const files = `p21\nn${presence}/${id}.lock\np32\nn${presence}/${otherId}.lock`;
    expect([...antigravityLockIds(files, '20  1\n21  20\n31  1\n32  31', 20, presence)]).toEqual([id]);
    expect([...antigravityLockIds(files, '20  1\n21  20\n31  1\n32  31', 31, presence)]).toEqual([otherId]);
    expect(antigravityLockIds(files, '', 11, presence).size).toBe(0);
  });

  it('reads prompts and Markdown, replacing truncated text without leaking tool output or metadata', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agy-transcript-'));
    const logs = join(root, 'brain', id, '.system_generated', 'logs');
    try {
      await mkdir(logs, { recursive: true });
      const preview = join(logs, 'transcript.jsonl');
      const fuller = join(logs, 'transcript_full.jsonl');
      await writeFile(preview, [
        step(1, 'USER_INPUT', '<USER_REQUEST>Review it.</USER_REQUEST>\n<ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA>'),
        step(2, 'GENERIC', 'tool output'),
        step(3, 'PLANNER_RESPONSE', '# Summary', ['content']),
        '{"step_index":4',
      ].join('\n'));
      await writeFile(fuller, step(3, 'PLANNER_RESPONSE', '# Summary\n\n```js\n  answer();\n```'));
      const reader = new AntigravityTranscriptReader(root);
      const messages = await reader.readConversation(null, id);
      expect(messages.map(({ role, text, turn }) => [role, text, turn])).toEqual([
        ['user', 'Review it.', 1],
        ['assistant', '# Summary\n\n```js\n  answer();\n```', 1],
      ]);
      const otherLogs = join(root, 'brain', otherId, '.system_generated', 'logs');
      await mkdir(otherLogs, { recursive: true });
      await symlink(preview, join(otherLogs, 'transcript.jsonl'));
      expect(await reader.readConversation(null, otherId)).toEqual([]);
      expect(await reader.readConversation(null, '../../other')).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
