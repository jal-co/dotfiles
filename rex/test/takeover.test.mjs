import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RexRecovery } from '../src/recovery.ts';
import { TaskStore } from '../src/tasks.ts';

const FORMER = { pid: 111, birth: 'old' };
const SELF = { pid: 333, birth: 'new' };
const RIVAL = { pid: 444, birth: 'rival' };

function publishSupport(store, owner, value = {}) {
  mkdirSync(join(store.root, 'coordinators'), { recursive: true });
  writeFileSync(join(store.root, 'coordinators', `${owner.pid}.json`), JSON.stringify({ version: 1, takeover: 1, pid: owner.pid, birth: owner.birth, hosted: [], ...value }));
}

function fixture({ agent = null, extra = {}, legacy = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rex-takeover-'));
  const store = new TaskStore(join(root, 'tasks'));
  const record = { version: 1, id: 'run-a', name: 'fixture', originCwd: root,
    surface: 'session:a/block:a', sessionFile: join(root, 'child.jsonl'), activityFile: join(root, 'activity.json'),
    owner: FORMER, identity: { pid: 222, birth: 'agent', command: 'pi' },
    logicalId: 'logical-a', generationId: 'generation-a', policyHash: 'hash', persistent: true, taskId: 'task-a', state: 'unknown', reason: 'Agent exited; completion is unconfirmed' };
  store.write(record);
  if (!legacy) publishSupport(store, FORMER);
  const births = { 111: 'old', 222: agent, 333: 'new', 444: 'rival', ...extra };
  const events = []; const ledger = []; const messages = []; const inbox = []; const scripts = []; const notes = []; const saved = []; const closed = [];
  const policy = { version: 2, logicalId: record.logicalId, generationId: record.generationId, policyHash: record.policyHash, persistent: true };
  const make = (owner) => new RexRecovery({ store,
    provider: { process: () => ({ foreground: { pid: 222 } }), sessions: new Set(), sendKeys: () => {}, closeTab: (surface) => closed.push(surface),
      inspectSurface: async () => ({ kind: 'present' }), waitForShellReady: async () => {}, runScript: (surface, command) => scripts.push({ surface, command }) },
    launch: { toolAllowlist: (tools) => tools, extensions: [] },
    worktrees: { records: () => [], save: (row) => saved.push(structuredClone(row)), verify: () => ({}) },
    protocol: { readSubagentSessionPolicy: () => policy, readPersistentTaskEvents: () => events, readPersistentDeliveryLedger: () => ledger,
      appendPersistentDeliveryLedger: (_file, row) => ledger.push(row), writePersistentTaskInbox: (_file, sequence, row) => inbox.push({ sequence, ...row }) },
    activity: { readSubagentActivityFile: () => ({ ok: true, activity: { phase: 'waiting' } }) },
    running: () => new Map(), send: (message) => messages.push(message), notify: (note) => notes.push(note), flags: { recovery: true, overview: true },
    owner, originCwd: root, holders: () => null, birth: (pid) => births[pid] ?? null, command: () => 'pi' });
  const self = make(SELF);
  return { root, store, record, births, events, ledger, messages, inbox, scripts, notes, saved, closed, policy, self, make };
}

const owner = (f) => f.store.read('run-a').owner;

test('a live coordinator fences the agents its host supervises, and only those', async () => {
  const f = fixture();
  publishSupport(f.store, FORMER, { hosted: ['run-a'] });
  await assert.rejects(f.self.resume({ sessionPath: f.record.sessionFile }), /Another live coordinator \(process 111\) owns fixture; nothing was resumed\. .*\/rex-takeover/);
  assert.throws(() => f.self.claim(f.record), /Another live coordinator \(process 111\) owns fixture/);
  assert.throws(() => f.self.retire({ id: 'run-a' }), /Another live coordinator \(process 111\) owns fixture/);
  assert.throws(() => f.self.stash({ id: 'run-a' }), /Another live coordinator \(process 111\) owns fixture; nothing was stashed/);
  assert.deepEqual(owner(f), FORMER);
  assert.equal(f.scripts.length, 0);
  f.self.close();
});

test('a task whose agent is gone is retired, stashed or resumed from any coordinator while the old one still runs', async () => {
  const retired = fixture();
  assert.equal(retired.self.retire({ id: 'run-a' }).status, 'retired');
  assert.deepEqual(owner(retired), SELF);
  retired.self.close();

  const stashed = fixture();
  assert.equal(stashed.self.stash({ id: 'run-a' }).stashed.at > 0, true);
  stashed.self.close();

  const resumed = fixture();
  assert.equal((await resumed.self.resume({ sessionPath: resumed.record.sessionFile })).status, 'resumed');
  assert.deepEqual(owner(resumed), SELF);
  assert.equal(resumed.scripts.length, 1);
  assert.match(resumed.scripts[0].command, /PI_REX_AGENT=1 OSC7577_TOKEN= /);
  resumed.self.close();
});

test('a coordinator that never published what it hosts keeps its tasks fenced', () => {
  const f = fixture({ legacy: true });
  assert.throws(() => f.self.retire({ id: 'run-a' }), /Another live coordinator \(process 111\) owns fixture/);
  assert.deepEqual(owner(f), FORMER);
  f.self.close();
});

test('the former owner cannot write a task back after another coordinator took it', () => {
  const f = fixture();
  const former = f.make(FORMER);
  const stale = f.store.read('run-a');
  publishSupport(f.store, SELF);
  f.self.retire({ id: 'run-a' });
  assert.equal(former.commit({ ...stale, reason: 'stale' }), false);
  assert.equal(f.store.read('run-a').stopConfirmed, true);
  former.close(); f.self.close();
});

test('startup names the older coordinator in one line instead of failing task by task', (context) => {
  const old = process.env.REX_BIN;
  process.env.REX_BIN = '/usr/bin/true';
  context.after(() => { if (old === undefined) delete process.env.REX_BIN; else process.env.REX_BIN = old; });
  const f = fixture({ agent: 'agent' });
  f.store.write({ ...f.record, id: 'run-b', name: 'second' });
  publishSupport(f.store, FORMER, { hosted: ['run-a', 'run-b'] });
  f.self.where = () => 'the "coordinator" tab (process 111)';
  f.self.start();
  assert.deepEqual(f.notes, ['fixture, second run under the older coordinator in the "coordinator" tab (process 111). Work on them there, or run /rex-takeover here to close that coordinator and move them here.']);
  assert.deepEqual(owner(f), FORMER);
  f.self.close();
});

test('/rex-takeover closes the older coordinator, waits for its exit and adopts its running agent', async () => {
  const f = fixture({ agent: 'agent' });
  publishSupport(f.store, FORMER, { hosted: ['run-a'] });
  const signals = [];
  const lines = await f.self.supersede(f.self.fenced(), { pause: 1, signal: (pid, name) => { signals.push([pid, name]); delete f.births[111]; } });
  assert.deepEqual(signals, [[111, 'SIGTERM']]);
  assert.deepEqual(lines, ['fixture: adopted with its running agent']);
  assert.deepEqual(owner(f), SELF);
  assert.equal(f.scripts.length, 0);
  f.self.close();
});

test('a takeover moves nothing while the older coordinator is still running', async () => {
  const f = fixture({ agent: 'agent' });
  publishSupport(f.store, FORMER, { hosted: ['run-a'] });
  await assert.rejects(f.self.supersede(f.self.fenced(), { pause: 1, wait: 5, signal: () => {} }), /process 111 has not exited/);
  assert.deepEqual(owner(f), FORMER);
  f.self.close();
});

test('adopting a task with no running agent leaves it for stop, stash or resume', async () => {
  const f = fixture();
  delete f.births[111];
  assert.match((await f.self.supersede([]))[0], /^fixture: no running agent to adopt .*stop, stash or resume/);
  assert.equal(f.self.retire({ id: 'run-a' }).status, 'retired');
  f.self.close();
});

test('claiming a running agent from a live coordinator that does not host it moves that coordinator\'s checkout lease', () => {
  const f = fixture({ agent: 'agent' });
  const checkout = { path: '/checkout', lease: { ...FORMER, runId: 'run-a' } };
  f.self.worktrees.records = () => [checkout];
  const record = { ...f.record, worktree: '/checkout' };
  f.store.write(record);
  assert.deepEqual(f.self.claim(record).owner, SELF);
  assert.deepEqual(f.saved.at(-1).lease, { ...SELF, runId: 'run-a' });
  f.self.close();
});

test('stopping a task whose agent is gone closes a tab where Rex restarted a bare pi, and says so', () => {
  const f = fixture();
  delete f.births[111];
  f.self.provider.process = () => ({ foreground: { pid: 2769, name: 'pi', argv0: 'pi' } });
  const result = f.self.retire({ id: 'run-a' });
  assert.match(result.reason, /Process 222 is absent\. Closing its tab ended pi \(process 2769\)/);
  assert.deepEqual(f.closed, ['session:a/block:a']);
  assert.equal(f.store.read('run-a').stopConfirmed, true);
  f.self.close();
});

test('a coordinator publishes the tasks it supervises and withdraws the file on close', () => {
  const f = fixture();
  f.self.running = () => new Map([['run-b', {}]]);
  f.self.publish();
  const file = join(f.store.root, 'coordinators', '333.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).hosted, ['run-b']);
  f.self.close();
  assert.equal(existsSync(file), false);
});

test('elsewhere names a task only while another live coordinator runs its agent', () => {
  const f = fixture({ agent: 'agent' });
  publishSupport(f.store, FORMER, { hosted: ['run-a'] });
  assert.equal(f.self.elsewhere({ name: 'fixture' }).owner.pid, 111);
  publishSupport(f.store, FORMER, { hosted: [] });
  assert.equal(f.self.elsewhere({ name: 'fixture' }), undefined);
  publishSupport(f.store, FORMER, { hosted: ['run-a'] });
  delete f.births[111];
  assert.equal(f.self.elsewhere({ id: 'run-a' }), undefined);
  f.self.close();
});
