/**
 * @fileoverview parseSubagentTimeline (src/subagent-timeline.ts): a subagent's
 * transcript as the conversation view's subagent screen draws it, messages and
 * steps in order, repeats counted once, results attached to their step.
 */
import { describe, expect, it } from 'vitest';
import { parseSubagentTimeline } from '../src/subagent-timeline.js';

const rows = (...entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join('\n');
const assistant = (id: string, part: unknown) => ({
  type: 'assistant',
  isSidechain: true,
  message: { id, content: [part] },
});

describe('parseSubagentTimeline', () => {
  it('puts the task, the steps with their output and the answer in order', () => {
    const timeline = parseSubagentTimeline(
      rows(
        { type: 'user', isSidechain: true, message: { role: 'user', content: 'Count the ticks' } },
        { type: 'attachment', attachment: { type: 'deferred_tools_delta' } },
        assistant('m1', {
          type: 'tool_use',
          id: 't1',
          name: 'Bash',
          input: { command: 'seq 3', description: 'Count', timeout: 9 },
        }),
        assistant('m1', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'seq 3' } }),
        {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 't1', content: '\x1b[32m1\n2\n3\x1b[0m', is_error: false }],
          },
        },
        assistant('m2', { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/etc/hosts' } }),
        assistant('m3', { type: 'text', text: 'Three ticks.' }),
        assistant('m3', { type: 'text', text: 'Three ticks.' })
      )
    );
    expect(timeline).toEqual([
      { kind: 'message', role: 'user', text: 'Count the ticks' },
      {
        kind: 'step',
        id: 't1',
        tool: 'Bash',
        input: { description: 'Count', command: 'seq 3' },
        done: true,
        error: false,
        output: '1\n2\n3',
      },
      {
        kind: 'step',
        id: 't2',
        tool: 'Read',
        input: { file_path: '/etc/hosts' },
        done: false,
        error: false,
        output: '',
      },
      { kind: 'message', role: 'assistant', text: 'Three ticks.' },
    ]);
  });

  it('marks a failed step, keeps the tail of a long output and skips injected reminders', () => {
    const long = 'x'.repeat(5000) + 'END';
    const timeline = parseSubagentTimeline(
      rows(
        { type: 'user', message: { content: [{ type: 'text', text: '<system-reminder>hidden</system-reminder>' }] } },
        assistant('m1', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'false' } }),
        {
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: long }], is_error: true },
            ],
          },
        },
        'not json'
      )
    );
    expect(timeline).toHaveLength(1);
    const step = timeline[0] as { error: boolean; output: string };
    expect(step.error).toBe(true);
    expect(step.output.endsWith('END')).toBe(true);
    expect(step.output.length).toBeLessThanOrEqual(1201);
  });
});
