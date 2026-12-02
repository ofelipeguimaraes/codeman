/**
 * @fileoverview A Claude Code subagent's transcript as a timeline: its messages and
 * the steps it took (each tool call, with whether it finished and a short tail of
 * what it printed), in the order they happened. Pure: the route reads the file and
 * hands the text in. Feeds the conversation view's subagent screen
 * (reading-pane-agents.js), which words each step for a person.
 *
 * A subagent transcript (`<project>/<session>/subagents/agent-<id>.jsonl`) is all
 * sidechain rows: `user` rows carry the task (a string) or tool results, `assistant`
 * rows carry text and `tool_use` blocks, one block per row. Rows the CLI repeats
 * (the same message id and text, the same tool_use id) count once.
 */

import { stripAnsi } from './utils/index.js';

export interface SubagentTimelineMessage {
  kind: 'message';
  role: 'user' | 'assistant';
  text: string;
}

export interface SubagentTimelineStep {
  kind: 'step';
  id: string;
  tool: string;
  /** The few input fields a person can read (command, file, pattern…), each capped. */
  input: Record<string, string>;
  done: boolean;
  error: boolean;
  /** The last lines the tool printed, capped. */
  output: string;
}

export type SubagentTimelineItem = SubagentTimelineMessage | SubagentTimelineStep;

const INPUT_KEYS = ['description', 'command', 'file_path', 'path', 'pattern', 'query', 'url', 'prompt', 'subject'];
const INPUT_CAP = 400;
const OUTPUT_CAP = 1200;
const MAX_ITEMS = 400;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : ''
    )
    .filter(Boolean)
    .join('\n');
}

function tail(text: string, cap: number): string {
  // ANSI colour codes would show as garbage in the browser.
  const clean = stripAnsi(text).replace(/\r/g, '');
  return clean.length > cap ? '…' + clean.slice(clean.length - cap) : clean;
}

export function parseSubagentTimeline(content: string): SubagentTimelineItem[] {
  const items: SubagentTimelineItem[] = [];
  const steps = new Map<string, SubagentTimelineStep>();
  const seenText = new Set<string>();
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let entry: { type?: unknown; isMeta?: unknown; message?: { id?: unknown; content?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if ((entry.type !== 'user' && entry.type !== 'assistant') || entry.isMeta) continue;
    const body = entry.message?.content;
    if (entry.type === 'user') {
      if (typeof body === 'string') {
        if (body.trim()) items.push({ kind: 'message', role: 'user', text: body });
        continue;
      }
      if (!Array.isArray(body)) continue;
      for (const part of body as Array<Record<string, unknown>>) {
        if (part?.type === 'tool_result') {
          const step = steps.get(String(part.tool_use_id ?? ''));
          if (!step) continue;
          step.done = true;
          step.error = part.is_error === true;
          step.output = tail(textOf(part.content), OUTPUT_CAP);
        } else if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          // Text the CLI injects for the model (reminders) is not the task.
          if (!part.text.trimStart().startsWith('<')) items.push({ kind: 'message', role: 'user', text: part.text });
        }
      }
      continue;
    }
    if (!Array.isArray(body)) continue;
    for (const part of body as Array<Record<string, unknown>>) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        const key = `${String(entry.message?.id ?? '')}\u0000${part.text}`;
        if (seenText.has(key)) continue;
        seenText.add(key);
        items.push({ kind: 'message', role: 'assistant', text: part.text });
      } else if (part?.type === 'tool_use' && typeof part.id === 'string' && !steps.has(part.id)) {
        const raw = (part.input && typeof part.input === 'object' ? part.input : {}) as Record<string, unknown>;
        const input: Record<string, string> = {};
        for (const key of INPUT_KEYS) {
          if (typeof raw[key] === 'string' && raw[key]) input[key] = (raw[key] as string).slice(0, INPUT_CAP);
        }
        const step: SubagentTimelineStep = {
          kind: 'step',
          id: part.id,
          tool: typeof part.name === 'string' ? part.name : 'tool',
          input,
          done: false,
          error: false,
          output: '',
        };
        steps.set(part.id, step);
        items.push(step);
      }
    }
  }
  return items.length > MAX_ITEMS ? items.slice(items.length - MAX_ITEMS) : items;
}
