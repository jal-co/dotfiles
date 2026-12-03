import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { tidy } from '../src/tidy.mjs';
import { TaskStore } from '../src/tasks.ts';
import { RexWorktrees } from '../src/worktrees.ts';
import { PullRequestStore } from '../src/pull-request-watcher.ts';
import { TaskHistory } from '../src/history.ts';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'rex-tidy-')));
  const root = join(base, 'rex');
  const repo = join(base, 'repo');
  const origin = join(base, 'coord');
  mkdirSync(repo); mkdirSync(origin);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
  mkdirSync(join(root, 'repositories'), { recursive: true });
  writeFileSync(join(root, 'repositories', 'a.json'), JSON.stringify({ repo, session: 'session:a' }));
  const heads = {};
  // Old-layout checkouts have no registry record; tidy finds them through Git.
  const checkout = (name, branch = name) => {
    const path = join(root, 'worktrees', 'old', name);
    git(repo, 'worktree', 'add', '-q', '-b', branch, path, 'main');
    git(path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', name);
    heads[branch] = git(path, 'rev-parse', 'HEAD');
    return path;
  };
  const store = new TaskStore(join(root, 'tasks'));
  const coordinatorSession = join(base, 'coordinator.jsonl');
  writeFileSync(coordinatorSession, `${JSON.stringify({ type: 'session', id: 'coordinator' })}\n`);
  const task = (name, extra = {}) => {
    writeFileSync(join(base, `${name}.jsonl`), `${JSON.stringify({ type: 'session', id: name })}\n`);
    store.write(record(name, extra));
  };
  const record = (name, extra) => ({ version: 1, id: name, name, originCwd: origin, surface: `session:a/block:${name}`,
    sessionFile: join(base, `${name}.jsonl`), activityFile: join(base, `${name}.activity`), owner: { pid: 1, birth: 'dead' }, identity: { pid: 2, birth: 'gone' }, ...extra });
  const history = new TaskHistory(join(root, 'history'));
  const lines = []; const closed = []; const merged = new Set(); const open = new Set();
  const run = (apply) => tidy({ apply, origin, root, store, worktrees: new RexWorktrees(undefined, { root }), pulls: new PullRequestStore(join(root, 'pull-requests')),
    history, coordinatorSession, holders: (path) => path.endsWith('/busy') ? [77] : [], closeTab: (surface) => closed.push(surface),
    pullsFor: (_repo, branch) => merged.has(branch) ? [{ number: 7, state: 'MERGED', headRefOid: heads[branch] }] : open.has(branch) ? [{ number: 8, state: 'OPEN', headRefOid: heads[branch] }] : [],
    classifyOptions: { birth: () => null, probe: (identity) => identity.pid === 3 ? { state: 'alive', reason: 'process 3 matches' } : { state: 'crashed', reason: `Process ${identity.pid} is absent` }, tab: () => null, holders: () => [], command: () => '-zsh' },
    log: (line) => lines.push(line) });
  return { base, root, repo, store, history, task, checkout, lines, closed, merged, open, heads, run };
}

test('a dry run changes nothing and says what it would do and why the rest stays', async () => {
  const f = fixture();
  const done = f.checkout('done'); f.merged.add('done');
  const dirty = f.checkout('dirty'); f.merged.add('dirty'); writeFileSync(join(dirty, 'note.txt'), 'x');
  const ahead = f.checkout('ahead'); f.merged.add('ahead');
  git(ahead, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'after the merge');
  f.checkout('unmerged'); f.open.add('unmerged');
  f.checkout('nopr');
  f.checkout('busy'); f.merged.add('busy');
  const live = f.checkout('live'); f.merged.add('live');
  f.task('gone-task', { worktree: done });
  f.task('live-task', { worktree: live, identity: { pid: 3, birth: 'x' } });
  assert.deepEqual(await f.run(false), { retired: 1, removed: 1, kept: 7 });
  assert.deepEqual(f.lines, [
    'would retire task gone-task: agent gone (Process 2 is absent); session, logs and checkout stay',
    'keep task live-task: its agent is running (process 3 matches)',
    'keep old/ahead: it has commits that are not in merged PR #7',
    'keep old/busy: process 77 runs in it',
    'keep old/dirty: 1 uncommitted or untracked change',
    'would remove old/done: PR #7 merged and the checkout is clean and fully in it; branch done and logs stay',
    'keep old/live: task live-task is still active',
    'keep old/nopr: branch nopr has no pull request',
    'keep old/unmerged: PR #8 of unmerged is open, not merged',
    '1 task to retire, 1 checkout to remove, 7 kept. Dry run: nothing changed. Run rex-tidy --apply to act.',
  ]);
  assert.ok(existsSync(done));
  assert.equal(f.store.read('gone-task').stopConfirmed, undefined);
  assert.deepEqual(f.closed, []);
});

test('--apply retires the gone task and removes only the merged, clean, fully pushed checkout, keeping its branch', async () => {
  const f = fixture();
  const done = f.checkout('done'); f.merged.add('done');
  const dirty = f.checkout('dirty'); f.merged.add('dirty'); writeFileSync(join(dirty, 'note.txt'), 'x');
  f.task('gone-task', { worktree: done });
  assert.deepEqual(await f.run(true), { retired: 1, removed: 1, kept: 1 });
  assert.equal(existsSync(done), false);
  assert.ok(existsSync(dirty));
  assert.equal(git(f.repo, 'rev-parse', 'done'), f.heads.done);
  assert.equal(git(f.repo, 'worktree', 'list').includes('/old/done'), false);
  const retired = f.store.read('gone-task');
  assert.equal(retired.stopConfirmed, true);
  assert.match(retired.reason, /^Retired by rex-tidy after confirmed agent exit/);
  assert.deepEqual(f.closed, ['session:a/block:gone-task']);
  assert.deepEqual(f.history.list('gone-task').map((row) => row.checkout), [done]);
  assert.deepEqual(await f.run(true), { retired: 0, removed: 0, kept: 1 });
});

test('a checkout is matched by the branch it is on now, not the one it was created with', async () => {
  const f = fixture();
  const path = f.checkout('first');
  git(path, 'branch', '-m', 'renamed');
  f.heads.renamed = f.heads.first;
  f.merged.add('renamed');
  await f.run(false);
  assert.match(f.lines[0], /^would remove old\/first: PR #7 merged.*branch renamed and logs stay$/);
});

test('a stashed task keeps its checkout', async () => {
  const f = fixture();
  const path = f.checkout('set-aside'); f.merged.add('set-aside');
  f.task('parked', { worktree: path, stopConfirmed: true, stashed: { at: 1 } });
  await f.run(true);
  assert.deepEqual(f.lines.slice(0, 2), ['keep task parked: stashed', 'keep old/set-aside: task parked is stashed']);
  assert.ok(existsSync(path));
});
