/**
 * @fileoverview `GET /api/cases/:name/git-summary`, the case picker's git chip: branch, files not
 * committed and worktrees of a REAL temp repository in the per-file temp HOME's case space
 * (`test/setup.ts`), `{ repo: false }` for a plain folder, and never git for a Docker workspace.
 * Port: N/A (app.inject()).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createMockRouteContext, safeRmHomeTree } from '../mocks/index.js';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { registerWorktreeRoutes } from '../../src/web/routes/worktree-routes.js';
import { CASES_DIR } from '../../src/web/route-helpers.js';
import { getDataDir } from '../../src/config/instance.js';
import { clearGitStatusCache, type GitRunner } from '../../src/git-workspace-status.js';

const ENV = {
  ...process.env,
  LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: ENV, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

let app: FastifyInstance;
let repo: string;

async function build(statusGit?: GitRunner): Promise<FastifyInstance> {
  const a = Fastify({ logger: false });
  registerWorktreeRoutes(a, createMockRouteContext() as never, { statusGit });
  installRouteErrorHandler(a);
  await a.ready();
  return a;
}

beforeEach(async () => {
  clearGitStatusCache();
  const dir = join(CASES_DIR, 'gitcase');
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), '# repo\n');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-q', '-m', 'init');
  repo = realpathSync(dir);
  app = await build();
});

afterEach(async () => {
  await app.close();
  await rm(join(getDataDir(), 'docker-hosts.json'), { force: true });
  await rm(join(getDataDir(), 'docker-cases.json'), { force: true });
  await rm(join(getDataDir(), 'linked-cases.json'), { force: true });
  safeRmHomeTree(CASES_DIR);
});

const summary = async (name = 'gitcase') => {
  clearGitStatusCache();
  return app.inject({ method: 'GET', url: `/api/cases/${name}/git-summary` });
};

describe('case git summary', () => {
  it('reports the branch, the files not committed and the worktrees', async () => {
    let res = await summary();
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ repo: true, branch: 'main', changes: 0, worktrees: 0, isWorktree: false });

    writeFileSync(join(repo, 'new.txt'), 'x\n');
    writeFileSync(join(repo, 'README.md'), '# changed\n');
    res = await summary();
    expect(res.json().data.changes).toBe(2);

    const wt = join(CASES_DIR, 'gitcase-wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/x', wt);
    res = await summary();
    expect(res.json().data.worktrees).toBe(1);

    // The worktree itself, opened as a case of its own.
    res = await summary('gitcase-wt');
    expect(res.json().data).toMatchObject({ repo: true, branch: 'feat/x', isWorktree: true, worktrees: 1 });
  });

  it('opens the window: branches, worktrees, remotes and recent commits, credentials redacted', async () => {
    git(repo, 'branch', 'feat/y');
    git(repo, 'remote', 'add', 'origin', 'https://user:s3cret@example.com/r.git');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/x', join(CASES_DIR, 'gitcase-wt'));
    clearGitStatusCache();
    const res = await app.inject({ method: 'GET', url: '/api/cases/gitcase/git-info' });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.repo).toBe(true);
    expect(data.branches.map((b: { name: string }) => b.name).sort()).toEqual(['feat/x', 'feat/y', 'main']);
    expect(data.branches.find((b: { current: boolean }) => b.current).name).toBe('main');
    expect(data.worktreeList).toHaveLength(2);
    expect(data.worktreeList[0]).toMatchObject({ main: true, current: true, branch: 'main' });
    expect(data.remotes).toEqual([{ name: 'origin', url: 'https://***:***@example.com/r.git' }]);
    expect(JSON.stringify(data)).not.toContain('s3cret');
    expect(data.commits[0]).toMatchObject({ subject: 'init', author: 'T' });
  });

  it('returns short previews of distinct files and the commits on each side of the upstream', async () => {
    git(repo, 'remote', 'add', 'origin', 'https://example.com/repo.git');
    git(repo, 'switch', '-q', '-c', 'incoming');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'remote change');
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(repo, 'switch', '-q', 'main');
    git(repo, 'branch', '--set-upstream-to=origin/main');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'local change');
    writeFileSync(join(repo, 'README.md'), '# staged\n');
    git(repo, 'add', 'README.md');
    writeFileSync(join(repo, 'README.md'), '# unstaged too\n');
    for (let i = 1; i <= 5; i++) writeFileSync(join(repo, `new-${i}.txt`), 'new\n');

    const res = await app.inject({ method: 'GET', url: '/api/cases/gitcase/git-info' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      changes: 6,
      changedFiles: ['README.md', 'new-1.txt', 'new-2.txt', 'new-3.txt'],
      ahead: 1,
      behind: 1,
      outgoingCommits: [{ subject: 'local change' }],
      incomingCommits: [{ subject: 'remote change' }],
    });
  });

  it('answers repo: false for a folder that is not a repository', async () => {
    mkdirSync(join(CASES_DIR, 'plain'), { recursive: true });
    const res = await summary('plain');
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ repo: false });
  });

  it('never runs git for a case inside a Docker workspace', async () => {
    let spawned = 0;
    await app.close();
    app = await build(async () => {
      spawned++;
      return '';
    });
    await mkdir(getDataDir(), { recursive: true });
    await writeFile(
      join(getDataDir(), 'docker-hosts.json'),
      JSON.stringify([{ id: 'd1', label: 'box', image: 'codeman/agent:base' }])
    );
    await writeFile(
      join(getDataDir(), 'docker-cases.json'),
      JSON.stringify([{ name: 'other', type: 'docker', hostId: 'd1', hostWorkspacePath: repo }])
    );
    const res = await summary();
    expect(res.json().data).toEqual({ repo: false });
    expect(spawned).toBe(0);
  });

  it('refuses a bad case name and a missing case', async () => {
    expect((await summary('../x')).statusCode).toBeGreaterThanOrEqual(400);
    expect((await summary('nosuchcase')).statusCode).toBe(404);
  });
});
