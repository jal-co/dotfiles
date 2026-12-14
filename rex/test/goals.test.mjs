import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { dueWakes, goalSessionFor, handleSibling, liveTask, parseSibling, sendOutcome } from '../src/goals.ts';
import { parseRequest, RequestInbox } from '../src/requests.ts';
import { beat } from '../src/work-heartbeat.ts';
import { addWork, changeWork, describeFriction, describeWork, findWork, logFriction, readWork, reviewFriction, unreviewedFriction, updateWork } from '../src/work.ts';

const agent = join(homedir(), '.pi/agent');
const version = readFileSync(join(agent, 'install/current-version'), 'utf8').trim();
const { loadExtensions } = await import(pathToFileURL(join(agent, 'install/releases', version, 'node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js')).href);

const PR7000 = 'https://github.com/mastra-ai/platform/pull/7000';
const PR7081 = 'https://github.com/mastra-ai/platform/pull/7081';
const tasks = [
  { id: 'a-old', logicalId: 'a-old', name: 'slack-approval-api', originCwd: '/coord', stopConfirmed: true, updatedAt: 1 },
  { id: 'a', logicalId: 'a', name: 'slack-approval-api', originCwd: '/coord', updatedAt: 2 },
  { id: 'b', logicalId: 'b', name: 'slack-identity-api', originCwd: '/coord', updatedAt: 3 },
  { id: 'c', logicalId: 'c', name: 'loner', originCwd: '/coord', updatedAt: 3 },
  { id: 'd', logicalId: 'd', name: 'other-goal', originCwd: '/coord', updatedAt: 3 },
];

function world(context) {
  const dir = mkdtempSync(join(tmpdir(), 'rex-goals-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'work.json');
  updateWork((doc) => {
    addWork(doc, { kind: 'goal', title: 'Slack approvals' });
    addWork(doc, { title: 'Account linking', goal: 'w1', task: 'slack-approval-api', pr: PR7000 });
    addWork(doc, { title: 'Attribute runs', goal: 'w1', task: 'slack-identity-api' });
    addWork(doc, { kind: 'goal', title: 'Elsewhere' });
    addWork(doc, { title: 'Other work', goal: 'w4', task: 'other-goal' });
    addWork(doc, { title: 'Loose fix', task: 'loner' });
  }, file);
  const sent = [];
  const outcomes = {};
  const deliver = async (to, message) => { sent.push([to, message]); return outcomes[to] ?? 'sent'; };
  const sibling = (params) => handleSibling(parseSibling(params), { tasks, origin: '/coord', deliver, file });
  return { file, sent, outcomes, sibling };
}

test('the newest live record owns a task name', () => {
  assert.equal(liveTask(tasks, '/coord', 'slack-approval-api').id, 'a');
  assert.equal(liveTask(tasks, '/elsewhere', 'slack-approval-api'), undefined);
});

test('sibling requests are validated before the coordinator runs them', () => {
  const request = (params) => ({ version: 1, id: '00000000-0000-4000-8000-000000000000', origin: '/coord', action: 'sibling', params, createdAt: Date.now() });
  assert.deepEqual(parseRequest(request({ from: 'b', kind: 'ask', to: 'slack-approval-api', request: ' merge main ', extra: 1 })), { tool: 'sibling', params: { from: 'b', kind: 'ask', to: 'slack-approval-api', request: 'merge main' } });
  assert.deepEqual(parseRequest(request({ from: 'b', kind: 'wait', pr: PR7000 })).params, { from: 'b', kind: 'wait', pr: PR7000 });
  assert.throws(() => parseRequest(request({ from: '../b', kind: 'ask', to: 'x', request: 'y' })), /Invalid sender/);
  assert.throws(() => parseRequest(request({ from: 'b', kind: 'ask', to: 'x y', request: 'y' })), /sibling task name/);
  assert.throws(() => parseRequest(request({ from: 'b', kind: 'wait', pr: 'https://github.com/a/b/pull/0' })), /canonical GitHub PR/);
  assert.throws(() => parseRequest(request({ from: 'b', kind: 'merge' })), /ask or wait/);
});

test('an ask reaches a sibling in the same goal with the standing permissions, and nobody else', async (context) => {
  const { sent, outcomes, sibling } = world(context);
  const done = await sibling({ from: 'b', kind: 'ask', to: 'slack-approval-api', request: 'Merge main into your branch so I can merge it into mine.' });
  assert.deepEqual([done.ok, sent.length, sent[0][0]], [true, 1, 'slack-approval-api']);
  assert.match(sent[0][1], /^Request from sibling task slack-identity-api \(goal w1 Slack approvals\):\nMerge main into your branch/);
  assert.match(sent[0][1], /never force push, rebase or rewrite history/);
  assert.match(sent[0][1], /rex_sibling ask to slack-identity-api/);
  const refused = await sibling({ from: 'b', kind: 'ask', to: 'other-goal', request: 'x' });
  assert.deepEqual([refused.ok, refused.friction, sent.length], [false, true, 1]);
  assert.match(refused.text, /not in a goal with slack-identity-api/);
  assert.match((await sibling({ from: 'c', kind: 'ask', to: 'slack-identity-api', request: 'x' })).text, /loner is not in a goal/);
  outcomes['slack-approval-api'] = 'busy';
  assert.match((await sibling({ from: 'b', kind: 'ask', to: 'slack-approval-api', request: 'x' })).text, /mid-turn/);
  outcomes['slack-approval-api'] = 'gone';
  const gone = await sibling({ from: 'b', kind: 'ask', to: 'slack-approval-api', request: 'x' });
  assert.deepEqual([gone.ok, gone.friction], [false, true]);
  assert.match(gone.text, /not running/);
});

test('a wait on an untracked PR adds it to the goal before the waiter and depends on it', async (context) => {
  const { file, sibling } = world(context);
  const done = await sibling({ from: 'b', kind: 'wait', pr: PR7081 });
  assert.match(done.text, /^w3 now wait on w7 \(https:\/\/github\.com\/mastra-ai\/platform\/pull\/7081\)\. You are resumed automatically/);
  let doc = readWork(file);
  assert.deepEqual(findWork(doc, 'w1').members.map((member) => member.id), ['w2', 'w7', 'w3']);
  assert.deepEqual(findWork(doc, 'w3').dependsOn, ['w7']);
  assert.equal(findWork(doc, 'w7').title, 'PR #7081 lands');
  await sibling({ from: 'b', kind: 'wait', pr: PR7081 });
  await sibling({ from: 'b', kind: 'wait', pr: PR7000 });
  doc = readWork(file);
  assert.equal(doc.entries.length, 7, 'an existing fix with that PR is reused');
  assert.deepEqual(findWork(doc, 'w3').dependsOn, ['w7', 'w2']);
  assert.match(describeWork(doc, findWork(doc, 'w1')), /3\. w3 \[blocked\] Attribute runs \(task slack-identity-api\); waits on w7 PR #7081 lands \(open\); waits on w2 Account linking \(open\)/);
});

test('a landed dependency resumes its waiting task once, retries a busy one and reports a gone one', async (context) => {
  const { file } = world(context);
  updateWork((doc) => changeWork(doc, 'w3', { dependsOn: ['w2'] }), file);
  const prs = { 7000: { state: 'OPEN' } };
  const run = async (command, args) => {
    if (command === 'gh' && args[1] === 'view') return JSON.stringify(prs[args[2]]);
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const woken = [];
  let outcome = 'busy';
  const wake = async (task, text) => { woken.push([task, text]); return outcome; };
  const tick = () => beat({ file, run, wake, now: Date.parse('2026-12-14T15:00:00Z') });
  assert.deepEqual((await tick()).notes, []);
  assert.deepEqual(woken, [], 'nothing wakes while the dependency is open');
  prs[7000] = { state: 'MERGED', mergedAt: '2026-12-14T14:33:26Z', mergeCommit: { oid: 'b81c' } };
  const busy = await tick();
  assert.deepEqual(busy.notes, ['w2 Account linking: PR #7000 merged, marked done.']);
  assert.equal(woken.length, 1);
  assert.match(woken[0][1], /^What you were waiting on has landed:\nw3 Attribute runs: w2 Account linking \(https:\/\/github\.com\/mastra-ai\/platform\/pull\/7000\) landed\.\nContinue that work now\./);
  assert.equal(findWork(readWork(file), 'w3').woke, undefined, 'a busy agent is retried on the next tick');
  outcome = 'sent';
  assert.deepEqual((await tick()).notes, ['w3 no longer wait on anything; resumed task slack-identity-api.']);
  assert.deepEqual((await tick()).notes, []);
  assert.equal(woken.length, 2, 'a resumed task is not told twice');
  updateWork((doc) => { addWork(doc, { title: 'Core release', state: 'done' }); changeWork(doc, 'w3', { dependsOn: ['w7'] }); }, file);
  outcome = 'gone';
  assert.deepEqual((await tick()).notes, ['w3 no longer wait on anything, but task slack-identity-api is not running, so nobody was resumed.']);
  assert.deepEqual(unreviewedFriction(readWork(file)).map((row) => [row.kind, row.task, row.text]), [['stale', 'slack-identity-api', 'w3 could resume, but task slack-identity-api was not running']]);
  assert.equal(dueWakes(readWork(file)).length, 0);
});

test('a task agent\'s rex_sibling call travels through the request inbox to the coordinator and back', async (context) => {
  const { file, sent } = world(context);
  const root = join(file, '..', 'requests');
  const old = process.env.REX_REQUEST_ROOT;
  process.env.REX_REQUEST_ROOT = root;
  const inbox = new RequestInbox({ origin: '/coord', root, tasks: () => tasks,
    run: (tool, params) => (tool === 'sibling' ? handleSibling(params, { tasks, origin: '/coord', file, deliver: async (to, message) => { sent.push([to, message]); return 'sent'; } }) : undefined) });
  inbox.start();
  context.after(async () => {
    if (old === undefined) delete process.env.REX_REQUEST_ROOT; else process.env.REX_REQUEST_ROOT = old;
    await inbox.close();
  });
  const entry = join(file, '..', 'extension.ts');
  writeFileSync(entry, `import { registerSibling } from ${JSON.stringify(fileURLToPath(new URL('../src/sibling.ts', import.meta.url)))};\nexport default (pi) => registerSibling(pi, 'a', { read: (id) => ({ id, originCwd: '/coord' }) });\n`);
  const loaded = await loadExtensions([entry], join(file, '..'));
  assert.deepEqual(loaded.errors, []);
  const tool = loaded.extensions[0].tools.get('rex_sibling').definition;
  const done = await tool.execute('call', { kind: 'ask', to: 'slack-identity-api', request: 'I pushed; merge 4479 into #7082.' });
  assert.match(done.content[0].text, /^Delivered to slack-identity-api/);
  assert.deepEqual(sent.map(([to]) => to), ['slack-identity-api']);
  assert.match(sent[0][1], /^Request from sibling task slack-approval-api/);
  await assert.rejects(tool.execute('call', { kind: 'ask', to: 'other-goal', request: 'x' }), /not in a goal with slack-approval-api/);
});

test('friction is logged, surfaced at most once a day while unreviewed, and cleared by review', async (context) => {
  const { file } = world(context);
  const day = Date.parse('2026-12-14T15:00:00Z');
  const tick = (now) => beat({ file, run: async () => { throw new Error('no network'); }, now });
  assert.deepEqual((await tick(day)).friction, []);
  updateWork((doc) => logFriction(doc, { kind: 'relay', task: 'slack-identity-api', text: 'Needed slack-approval-api to merge main; only Justin could relay it' }, '2026-12-14T14:00:00.000Z'), file);
  assert.throws(() => updateWork((doc) => logFriction(doc, { kind: 'mood', text: 'x' }), file), /Friction kind must be one of relay, stale, interrupt, other/);
  const first = await tick(day);
  assert.deepEqual(first.friction.map((row) => row.kind), ['relay']);
  assert.equal(describeFriction(first.friction), '2026-12-14 14:00 relay (slack-identity-api): Needed slack-approval-api to merge main; only Justin could relay it');
  assert.deepEqual((await tick(day + 3_600_000)).friction, [], 'not again the same day');
  assert.equal((await tick(day + 25 * 3_600_000)).friction.length, 1, 'still unreviewed the next day');
  assert.equal(updateWork((doc) => reviewFriction(doc), file).result.length, 1);
  assert.deepEqual((await tick(day + 50 * 3_600_000)).friction, []);
  assert.deepEqual(unreviewedFriction(readWork(file)), []);
});

test('only a full queue or a slow hand-off is retried; an unattached agent is reported', () => {
  assert.equal(sendOutcome('Persistent specialist "x" is busy or stopped; task t was rejected-busy. Resend after the pending result.'), 'busy');
  assert.equal(sendOutcome('x runs under the coordinator in process 1, which did this: No coordinator picked the request up within 60s'), 'busy');
  assert.equal(sendOutcome('This task is not safely attached. Do not launch a replacement; inspect its retained Rex session.'), 'gone');
});

test('a task whose fix is in an open goal opens in that goal\'s session', (context) => {
  const { file } = world(context);
  assert.deepEqual(goalSessionFor('slack-identity-api', file), { key: 'goal:w1', label: 'slack-approvals' });
  assert.equal(goalSessionFor('loner', file), undefined);
  assert.equal(goalSessionFor('nobody', file), undefined);
  updateWork((doc) => { changeWork(doc, 'w2', { state: 'dropped' }); changeWork(doc, 'w3', { state: 'dropped' }); changeWork(doc, 'w1', { state: 'done' }); }, file);
  assert.equal(goalSessionFor('slack-identity-api', file), undefined, 'a closed goal no longer gathers tabs');
  assert.equal(goalSessionFor('x', join(file, '..', 'missing', 'work.json')), undefined);
});
