/** Read the local agy conversation paired with this pane, falling back to the screen when unavailable. */
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { collectDescendants, isSignalablePid } from './proc-tree.js';
import { LRUMap } from './utils/lru-map.js';
import type { ResponseViewerTranscriptBlock } from './web/response-viewer-transcript.js';

const exec = promisify(execFile);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGES = 300;
const MAX_MESSAGE_CHARS = 128 * 1024;

type Message = ResponseViewerTranscriptBlock & { timestamp: string; turn: number };
type Step = { step: number; kind: 'prompt' | 'response'; text: string; timestamp: string; truncated: boolean };

export function parseAntigravitySteps(jsonl: string): Step[] {
  const steps: Step[] = [];
  for (const line of jsonl.split('\n')) {
    // Reasoning and tool records can dwarf the actual conversation.
    if (!line.includes('USER_INPUT') && !line.includes('PLANNER_RESPONSE')) continue;
    try {
      const row = JSON.parse(line);
      if (!Number.isSafeInteger(row?.step_index) || typeof row.content !== 'string') continue;
      const kind = row.type === 'USER_INPUT' ? 'prompt' : row.type === 'PLANNER_RESPONSE' ? 'response' : null;
      if (!kind) continue;
      const text =
        kind === 'prompt'
          ? (/<USER_REQUEST>\r?\n?([\s\S]*)\r?\n?<\/USER_REQUEST>/.exec(row.content)?.[1] ?? row.content)
          : row.content;
      if (!text.trim()) continue;
      steps.push({
        step: row.step_index,
        kind,
        text: text.trimEnd().slice(0, MAX_MESSAGE_CHARS),
        timestamp: typeof row.created_at === 'string' ? row.created_at : '',
        truncated: Array.isArray(row.truncated_fields) && row.truncated_fields.includes('content'),
      });
    } catch {
      // The last record may be incomplete while agy is writing it.
    }
  }
  return steps;
}

export function antigravityMessages(preview: Step[], full: Step[] = []): Message[] {
  const steps = new Map(preview.map((step) => [step.step, step]));
  for (const step of full) {
    if (!steps.has(step.step) || steps.get(step.step)?.truncated) steps.set(step.step, step);
  }
  let turn = 0;
  return [...steps.values()]
    .sort((a, b) => a.step - b.step)
    .slice(-MAX_MESSAGES)
    .map(({ kind, text, timestamp }) => {
      if (kind === 'prompt') turn += 1;
      return {
        kind,
        label: kind === 'prompt' ? 'Prompt' : 'Response',
        role: kind === 'prompt' ? 'user' : 'assistant',
        text,
        timestamp,
        turn,
      };
    });
}

/** Match a lock held open by this agy process or one of the pane's descendants. */
export function antigravityLockIds(files: string, processes: string, rootPid: number, presence: string): Set<string> {
  const byParent = new Map<number, number[]>();
  for (const row of processes.trim().split('\n')) {
    const [pid, parent] = row.trim().split(/\s+/).map(Number);
    if (!isSignalablePid(pid) || !Number.isInteger(parent)) continue;
    const children = byParent.get(parent) || [];
    children.push(pid);
    byParent.set(parent, children);
  }
  const pids = new Set([rootPid, ...collectDescendants(rootPid, byParent)]);
  const ids = new Set<string>();
  let ours = false;
  for (const line of files.split('\n')) {
    if (line.startsWith('p')) ours = pids.has(Number(line.slice(1)));
    if (!ours || !line.startsWith('n')) continue;
    const path = line.slice(1);
    if (!path.startsWith(`${presence}/`) || !path.endsWith('.lock')) continue;
    const id = path.slice(presence.length + 1, -'.lock'.length);
    if (UUID.test(id)) ids.add(id);
  }
  return ids;
}

export class AntigravityTranscriptReader {
  private snapshot?: { at: number; result: Promise<[string, string]> };
  private readonly cache = new LRUMap<string, { signature: string; steps: Step[] }>({ maxSize: 12 });

  constructor(private readonly root = join(homedir(), '.gemini', 'antigravity-cli')) {}

  private async conversationId(
    pid: number | null | undefined,
    resumeId: string | undefined
  ): Promise<string | undefined> {
    if (isSignalablePid(pid)) {
      const presence = join(this.root, 'presence');
      if (!this.snapshot || Date.now() - this.snapshot.at > 2000) {
        const run = (file: string, args: string[]) =>
          exec(file, args, { timeout: 1500, maxBuffer: 2 * 1024 * 1024 })
            .then(({ stdout }) => stdout)
            .catch((error: { code?: number; stdout?: string }) => {
              // lsof can report a matching lock and still exit 1 for other entries in +d.
              return file === 'lsof' && error.code === 1 ? (error.stdout ?? '') : '';
            });
        this.snapshot = {
          at: Date.now(),
          result: Promise.all([
            run('lsof', ['-nP', '-a', '-c', 'agy', '-Fpn', '+d', presence]),
            run('ps', ['-ax', '-o', 'pid=,ppid=']),
          ]),
        };
      }
      const [files, processes] = await this.snapshot.result;
      const ids = antigravityLockIds(files, processes, pid, presence);
      if (ids.size > 0) return ids.size === 1 ? ids.values().next().value : undefined;
    }
    return resumeId && UUID.test(resumeId) ? resumeId : undefined;
  }

  private async read(path: string, root: string): Promise<Step[]> {
    // These logs are private, so a symlink must never substitute another file.
    if ((await realpath(path)) !== join(root, path.slice(this.root.length + 1))) return [];
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !stat.size) return [];
      const signature = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      const cached = this.cache.get(path);
      if (cached?.signature === signature) return cached.steps;
      const offset = Math.max(0, stat.size - MAX_READ_BYTES);
      const buffer = Buffer.alloc(stat.size - offset);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      const text = buffer.toString('utf8', 0, bytesRead);
      const steps = parseAntigravitySteps(offset ? text.slice(text.indexOf('\n') + 1) : text).slice(-MAX_MESSAGES);
      this.cache.set(path, { signature, steps });
      return steps;
    } finally {
      await file.close();
    }
  }

  async readConversation(pid: number | null | undefined, resumeId?: string): Promise<Message[]> {
    const id = await this.conversationId(pid, resumeId);
    if (!id) return [];
    const path = join(this.root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    const root = await realpath(this.root).catch(() => null);
    if (!root) return [];
    const read = (file: string) => this.read(file, root).catch(() => []);
    const preview = await read(path);
    const full =
      preview.length === 0 || preview.some((step) => step.truncated)
        ? await read(join(dirname(path), 'transcript_full.jsonl'))
        : [];
    return antigravityMessages(preview, full);
  }
}
