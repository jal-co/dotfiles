import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { duplicateKey, parseRequest, RequestInbox } from '../src/requests.ts';
import { quietDuringTeardown, readTeardown, receiveTeardown, registerTeardown, runTeardown, writeTeardown } from '../src/teardown.ts';

const TASK = { id: 'task-1', logicalId: 'task-1', name: 'fix-toast', originCwd: '/coord', generationId: 'gen-1', worktree: '/wt/fix-toast', surface: 'session:s/block:b', state: 'done' };
const request = (params, now = Date.now()) => ({ version: 1, id: '00000000-0000-4000-8000-000000000001', origin: '/coord', action: 'teardown', params, createdAt: now });

const OWNED = { path: TASK.worktree, branch: 'fix/toast', manifest: { value: { id: 'task-1', name: 'fix-toast' } } };

function world(context, { task = TASK, records = [OWNED], dirty = false, unpushed = false, servers = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rex-teardown-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = [];
  let current = task && { ...task };
  const store = { read: () => current, list: () => (current ? [current] : []) };
  const deps = {
    root, store, timeout: 2_000, pause: 1,
    stop: async (row) => { calls.push(['stop', row.id, readTeardown(row.id, root)?.summary, current.state]); current = { ...current, stopConfirmed: true }; return { ok: true, text: 'stopped' }; },
    exited: () => Boolean(current?.stopConfirmed),
    checkouts: () => records,
    dirty: () => dirty,
    unpushed: () => unpushed,
    remove: async (path) => { calls.push(['remove', path]); return `Removed ${path}; logs archived.`; },
    runs: (path) => servers.filter((run) => run.cwd === path),
    devServer: async (verb, id) => { calls.push([verb, id]); },
  };
  const receive = (params = {}) => receiveTeardown({ id: TASK.id, generationId: 'gen-1', summary: 'Shipped #12; nothing left.', companions: [], ...params }, { tasks: current ? [current] : [], origin: '/coord', root });
  return { root, calls, deps, receive, set: (change) => { current = { ...current, ...change }; } };
}

test('a teardown request needs Justin\'s confirmation, a task identity and a report, and shares the task\'s duplicate key', () => {
  assert.throws(() => parseRequest(request({ id: 'task-1', generationId: 'gen-1', summary: 'done' })), /confirmation in the task tab/);
  assert.throws(() => parseRequest(request({ id: 'task-1', summary: 'done', confirmed: true })), /Invalid task identity/);
  assert.throws(() => parseRequest(request({ id: 'task-1', generationId: 'gen-1', summary: ' ', confirmed: true })), /final report/);
  assert.throws(() => parseRequest(request({ id: 'task-1', generationId: 'gen-1', summary: 'done', confirmed: true, companions: ['relative/path'] })), /absolute paths/);
  const parsed = parseRequest(request({ id: 'task-1', generationId: 'gen-1', summary: 'done', confirmed: true, companions: ['/wt/other'] }));
  assert.deepEqual(parsed, { tool: 'teardown', params: { id: 'task-1', generationId: 'gen-1', summary: 'done', companions: ['/wt/other'] } });
  assert.equal(duplicateKey(parsed), duplicateKey({ tool: 'subagent_stop', params: { id: 'task-1' } }), 'a stop and a teardown of one task never run at once');
});

test('the report is stored before anything stops, and a repeated request is not a second teardown', async (context) => {
  const w = world(context);
  assert.equal(w.receive({ generationId: 'old-gen' }).ok, false, 'a request from an earlier agent generation is refused');
  assert.equal(w.receive({ id: 'other-task' }).ok, false);
  assert.equal(readTeardown(TASK.id, w.root), undefined, 'refusals record nothing');
  const first = w.receive();
  assert.equal(first.outcome, 'received');
  assert.equal(readTeardown(TASK.id, w.root).summary, 'Shipped #12; nothing left.');
  assert.equal(w.receive().outcome, 'duplicate');
  const record = await runTeardown(TASK.id, w.deps);
  assert.deepEqual(w.calls[0].slice(0, 3), ['stop', TASK.id, 'Shipped #12; nothing left.'], 'the report was on disk when the agent was stopped');
  assert.equal(record.done.ok, true);
  assert.match(w.receive().text, /^Already torn down: /);
  w.set({ generationId: 'gen-2', stopConfirmed: false });
  assert.equal(w.receive({ generationId: 'gen-2' }).outcome, 'received', 'a resumed task can be torn down again');
});

test('a clean, pushed, owned checkout is removed after the agent stops and its dev servers are stopped', async (context) => {
  const w = world(context, { servers: [{ id: 'web', cwd: TASK.worktree, state: 'up' }, { id: 'old', cwd: TASK.worktree, state: 'down' }] });
  w.receive();
  const record = await runTeardown(TASK.id, w.deps);
  assert.deepEqual(w.calls.map(([verb, id]) => `${verb} ${id}`), ['stop task-1', 'stop web', `remove ${TASK.worktree}`, 'forget web', 'forget old']);
  assert.match(record.done.text, /^Stopped fix-toast and closed its tab\. Stopped dev server web\. Removed \/wt\/fix-toast; logs archived\.$/);
  const replay = await runTeardown(TASK.id, w.deps);
  assert.equal(w.calls.length, 5, 'a replay after a reload does nothing again');
  assert.deepEqual(replay.done, record.done);
});

test('the agent finishes its turn before it is stopped', async (context) => {
  const w = world(context, { task: { ...TASK, state: 'working' } });
  w.receive();
  setTimeout(() => w.set({ state: 'done' }), 20);
  await runTeardown(TASK.id, w.deps);
  assert.deepEqual([w.calls[0][0], w.calls[0][3]], ['stop', 'done'], 'stopped only once its turn ended');
});

test('uncommitted or unpushed work, a refused removal or a failed stop keeps the checkout and names the blocker', async (context) => {
  for (const [options, pattern] of [
    [{ dirty: true }, /Kept checkout \/wt\/fix-toast: it has uncommitted changes, which were left as they are\.$/],
    [{ unpushed: true }, /Kept checkout \/wt\/fix-toast: it has commits that are on no remote, which were not pushed\.$/],
  ]) {
    const w = world(context, options);
    w.receive();
    const record = await runTeardown(TASK.id, w.deps);
    assert.equal(record.done.ok, false);
    assert.match(record.done.text, pattern);
    assert.ok(!w.calls.some(([verb]) => verb === 'remove'));
  }
  const refused = world(context);
  refused.receive();
  const record = await runTeardown(TASK.id, { ...refused.deps, remove: async () => { throw new Error('a process still holds it'); } });
  assert.match(record.done.text, /Kept checkout \/wt\/fix-toast: a process still holds it\.$/);
  const stuck = world(context);
  stuck.receive();
  const failed = await runTeardown(TASK.id, { ...stuck.deps, stop: async () => ({ ok: false, text: 'another coordinator owns it' }) });
  assert.equal(failed.done.text, 'fix-toast did not stop (another coordinator owns it), so nothing was removed.');
});

test('companion checkouts are removed only when Rex manages them for this task', async (context) => {
  const records = [
    OWNED,
    { path: '/wt/mastra-companion', manifest: { value: { id: 'task-1', name: 'fix-toast' } } },
    { path: '/wt/someone-else', manifest: { value: { id: 'task-2', name: 'other-task' } } },
  ];
  const w = world(context, { records });
  w.receive({ companions: ['/wt/mastra-companion', '/wt/someone-else', '/wt/raw-git'] });
  const record = await runTeardown(TASK.id, w.deps);
  assert.deepEqual(w.calls.filter(([verb]) => verb === 'remove').map(([, path]) => path), [TASK.worktree, '/wt/mastra-companion']);
  assert.match(record.done.text, /Kept companion checkout \/wt\/someone-else: Rex has not registered it to this task\./);
  assert.match(record.done.text, /Kept companion checkout \/wt\/raw-git: Rex has not registered it to this task\./);
});

test('a task outside a managed worktree is stopped and its directory left alone', async (context) => {
  const w = world(context, { task: { ...TASK, worktree: undefined }, records: [] });
  w.receive();
  const record = await runTeardown(TASK.id, w.deps);
  assert.equal(record.done.text, 'Stopped fix-toast and closed its tab. It had no Rex-managed checkout, so its working directory was left alone.');
});

test('the host\'s stop and completion notices for a task being torn down are quiet until its outcome is posted', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'rex-teardown-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const stopped = { customType: 'subagent_stop', details: { facts: { logicalId: 'task-1' } } };
  const finished = { customType: 'subagent_result', details: { name: 'fix-toast' } };
  assert.equal(quietDuringTeardown(stopped, root), false);
  writeTeardown({ version: 1, id: 'task-1', logicalId: 'task-1', name: 'fix-toast', origin: '/coord', summary: 'done', companions: [] }, root);
  assert.equal(quietDuringTeardown(stopped, root), true);
  assert.equal(quietDuringTeardown(finished, root), true);
  assert.equal(quietDuringTeardown({ customType: 'subagent_ping', details: { name: 'fix-toast' } }, root), false, 'a question from the task still shows');
  assert.equal(quietDuringTeardown({ customType: 'subagent_result', details: { name: 'other-task' } }, root), false);
  writeTeardown({ ...readTeardown('task-1', root), notified: 1 }, root);
  assert.equal(quietDuringTeardown(stopped, root), false);
});

test('the task tool hands off only after Justin confirms in its tab, and returns once the coordinator has the report', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'rex-teardown-requests-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.REX_REQUEST_ROOT;
  process.env.REX_REQUEST_ROOT = root;
  context.after(() => { if (previous === undefined) delete process.env.REX_REQUEST_ROOT; else process.env.REX_REQUEST_ROOT = previous; });
  const received = [];
  const inbox = new RequestInbox({ root, origin: '/coord', tasks: () => [TASK], run: async (tool, params) => { received.push({ tool, params }); return { ok: true, outcome: 'received', text: 'The coordinator has your final report.' }; } });
  inbox.start();
  context.after(() => inbox.close());
  let tool;
  registerTeardown({ registerTool: (definition) => { tool = definition; } }, TASK.id, { read: () => TASK });
  const run = (ctx) => tool.execute('call', { summary: 'Shipped #12.' }, undefined, undefined, ctx);
  await assert.rejects(run({ hasUI: false }), /no UI here; nothing was handed off/);
  const declined = await run({ hasUI: true, ui: { confirm: async () => false } });
  assert.match(declined.content[0].text, /did not confirm, so nothing was handed off/);
  assert.deepEqual(received, []);
  const accepted = await run({ hasUI: true, ui: { confirm: async () => true } });
  assert.equal(accepted.content[0].text, 'The coordinator has your final report.');
  assert.deepEqual(received, [{ tool: 'teardown', params: { id: 'task-1', generationId: 'gen-1', summary: 'Shipped #12.', companions: [] } }]);
});

test('a task still working when the wait ends is not stopped, and can be asked again', async (context) => {
  const w = world(context, { task: { ...TASK, state: 'working' } });
  w.receive();
  const record = await runTeardown(TASK.id, { ...w.deps, timeout: 30 });
  assert.deepEqual(w.calls, [], 'no stop and no removal on a busy timeout');
  assert.equal(record.done.ok, false);
  assert.equal(record.done.text, 'fix-toast was still working after 0s, so nothing was stopped or removed. Ask it to tear down again once it is idle.');
  w.set({ state: 'done' });
  assert.equal(w.receive().outcome, 'received', 'a blocked teardown can be requested again');
  assert.equal((await runTeardown(TASK.id, w.deps)).done.ok, true);
});

test('ownership is the exact registered path bound to the task\'s durable ID, never its name or tab', async (context) => {
  for (const records of [
    [{ ...OWNED, manifest: { value: { id: 'someone-else', name: 'fix-toast' } } }],
    [{ path: TASK.worktree, surfaceId: TASK.surface, manifest: { value: { name: 'fix-toast' } } }],
    [{ path: TASK.worktree }],
    [{ ...OWNED, path: '/wt/fix-toast-other' }],
  ]) {
    const w = world(context, { records });
    w.receive();
    const record = await runTeardown(TASK.id, w.deps);
    assert.ok(!w.calls.some(([verb]) => verb === 'remove'), JSON.stringify(records));
    assert.match(record.done.text, /Kept checkout \/wt\/fix-toast: Rex has not registered it to this task\./);
  }
});

test('a task resumed or relaunched after the request is not stopped or cleaned up, on a replay too', async (context) => {
  const before = world(context);
  before.receive();
  before.set({ generationId: 'gen-2' });
  const replay = await runTeardown(TASK.id, before.deps);
  assert.deepEqual(before.calls, []);
  assert.equal(replay.done.text, 'fix-toast is no longer the agent that asked (it was resumed or relaunched), so nothing was stopped or removed.');

  const during = world(context, { task: { ...TASK, state: 'working' } });
  during.receive();
  setTimeout(() => during.set({ state: 'done', generationId: 'gen-2' }), 20);
  await runTeardown(TASK.id, during.deps);
  assert.deepEqual(during.calls, [], 'the generation is rechecked after the wait, right before the stop');

  const afterStop = world(context);
  afterStop.receive();
  const record = await runTeardown(TASK.id, { ...afterStop.deps, stop: async () => { afterStop.set({ stopConfirmed: true, generationId: 'gen-2' }); return { ok: true, text: 'stopped' }; } });
  assert.ok(!afterStop.calls.some(([verb]) => verb === 'remove'), 'and again right before each removal');
  assert.match(record.done.text, /Kept checkout \/wt\/fix-toast: fix-toast is no longer the agent that asked/);

  const stoppedBeforeReload = world(context, { task: { ...TASK, stopConfirmed: true } });
  stoppedBeforeReload.receive();
  await runTeardown(TASK.id, stoppedBeforeReload.deps);
  assert.deepEqual(stoppedBeforeReload.calls.map(([verb]) => verb), ['remove'], 'a replay after the stop finishes only the removal');
});

test('the teardown guidance never asks the agent to commit or push', () => {
  let tool;
  registerTeardown({ registerTool: (definition) => { tool = definition; } }, TASK.id, { read: () => TASK });
  assert.match(tool.description, /Teardown never authorizes a commit or push/);
  assert.doesNotMatch(tool.description, /[Cc]ommit and push first/);
});
