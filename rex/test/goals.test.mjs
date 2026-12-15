import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { batchWakes, dueWakes, goalSessionFor, handleSibling, liveTask, organize, parseSibling, questionProblems, sendOutcome } from '../src/goals.ts';
import { parseRequest, RequestInbox } from '../src/requests.ts';
import { beat } from '../src/work-heartbeat.ts';
import { addWork, changeWork, describeFriction, describeFrictionStatus, describeWork, dismissFriction, findWork, frictionStatus, linkFriction, logFriction, openFriction, readWork, recordRelease, updateWork } from '../src/work.ts';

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

test('a commit SHA is flagged, but a UUID or an ID inside a URL is not', () => {
  const ask = (question) => questionProblems({ question, options: [{ label: 'Yes (Recommended)' }] });
  assert.deepEqual(ask('Open https://platform.app.localhost/orgs/org_01M89F4EPWD7SSQSB33DKAY16A/agents/462334c4-4f20-45f3-b50e-82bf70c8b093/chat?settings=tools and try it.'), []);
  assert.deepEqual(ask('Run 462334c4-4f20-45f3-b50e-82bf70c8b093 again?'), []);
  assert.deepEqual(ask('Should this wait until 3c6c68a5aa merges?'), ['quotes a commit SHA']);
});

test('sibling requests are validated before the coordinator runs them', () => {
  const request = (params) => ({ version: 1, id: '00000000-0000-4000-8000-000000000000', origin: '/coord', action: 'sibling', params, createdAt: Date.now() });
  assert.deepEqual(parseRequest(request({ from: 'b', kind: 'ask', to: 'slack-approval-api', request: ' merge main ', extra: 1 })), { tool: 'sibling', params: { from: 'b', kind: 'ask', to: 'slack-approval-api', request: 'merge main' } });
  assert.deepEqual(parseRequest(request({ from: 'b', kind: 'wait', pr: PR7000 })).params, { from: 'b', kind: 'wait', pr: PR7000 });
  assert.throws(() => parseRequest(request({ from: '../b', kind: 'ask', to: 'x', request: 'y' })), /Invalid sender/);
  assert.throws(() => parseRequest(request({ from: 'b', kind: 'ask', to: 'x y', request: 'y' })), /sibling task name/);
  assert.throws(() => parseRequest(request({ from: 'b', kind: 'wait', pr: 'https://github.com/a/b/pull/0' })), /canonical GitHub PR/);
  assert.throws(() => parseRequest(request({ from: 'b', kind: 'merge' })), /ask, wait or status/);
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
  assert.equal(findWork(doc, 'w3').waiting, true, 'the task declared this wait, so it is woken when it lands');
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
  // As rex_sibling wait leaves it: the task itself declared the wait.
  updateWork((doc) => { changeWork(doc, 'w3', { dependsOn: ['w2'] }); findWork(doc, 'w3').waiting = true; }, file);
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
  assert.equal(findWork(readWork(file), 'w3').waiting, undefined, 'a wake answers the wait');
  updateWork((doc) => { addWork(doc, { title: 'Core release', state: 'done' }); changeWork(doc, 'w3', { dependsOn: ['w7'] }); findWork(doc, 'w3').waiting = true; }, file);
  outcome = 'gone';
  assert.deepEqual((await tick()).notes, ['w3 no longer wait on anything, but task slack-identity-api is not running, so nobody was resumed.']);
  assert.deepEqual(openFriction(readWork(file)).map((row) => [row.kind, row.task, row.text]), [['stale', 'slack-identity-api', 'w3 could resume, but task slack-identity-api was not running']]);
  assert.deepEqual(dueWakes(readWork(file)), { wakes: [], unblocked: [] });
});

test('a dependency the coordinator planned tells the coordinator once instead of waking a task that may have finished', async (context) => {
  const { file } = world(context);
  updateWork((doc) => { changeWork(doc, 'w3', { dependsOn: ['w2'] }); changeWork(doc, 'w2', { pr: '' }); }, file);
  const woken = [];
  const tick = () => beat({ file, run: async () => '[]', wake: async (task) => { woken.push(task); return 'sent'; }, now: Date.parse('2026-12-14T15:00:00Z') });
  assert.deepEqual((await tick()).notes, []);
  updateWork((doc) => changeWork(doc, 'w2', { state: 'done' }), file);
  assert.deepEqual((await tick()).decisions, ['w3 Attribute runs is unblocked: w2 landed. slack-identity-api was not waiting on it, so it was not woken; mark w3 done if slack-identity-api already finished it, otherwise hand it over.']);
  assert.deepEqual((await tick()).decisions, [], 'said once');
  assert.deepEqual(woken, []);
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

test('friction stays open until its linked fix lands, gets one status per pattern a day, and a repeat after the fix is a regression', async (context) => {
  const { file } = world(context);
  const day = Date.parse('2026-12-14T15:00:00Z');
  const tick = (now) => beat({ file, run: async () => { throw new Error('no network'); }, now });
  assert.equal((await tick(day)).friction, undefined);
  updateWork((doc) => {
    logFriction(doc, { kind: 'relay', task: 'slack-identity-api', text: 'Needed slack-approval-api to merge main; only Justin could relay it' }, '2026-12-14T14:00:00.000Z');
    logFriction(doc, { kind: 'interrupt', text: 'Asked Justin to approve a clean merged cleanup' }, '2026-12-14T14:10:00.000Z');
    logFriction(doc, { kind: 'other', text: 'One-off typo in a brief' }, '2026-12-14T14:20:00.000Z');
  }, file);
  assert.throws(() => updateWork((doc) => logFriction(doc, { kind: 'mood', text: 'x' }), file), /Friction kind must be one of relay, stale, interrupt, other/);
  const first = (await tick(day)).friction;
  assert.deepEqual(first.unfiled.map((row) => row.id), ['f1', 'f2', 'f3']);
  assert.equal(describeFrictionStatus(first), 'Not filed yet:\nf1 2026-12-14 14:00 relay (slack-identity-api): Needed slack-approval-api to merge main; only Justin could relay it\nf2 2026-12-14 14:10 interrupt: Asked Justin to approve a clean merged cleanup\nf3 2026-12-14 14:20 other: One-off typo in a brief');
  assert.equal((await tick(day + 3_600_000)).friction, undefined, 'not again the same day');
  updateWork((doc) => {
    const fix = addWork(doc, { title: 'Let siblings ask each other', task: 'rex-goals-build', repo: 'dotfiles' });
    linkFriction(doc, fix.id, ['f1', 'f2']);
    dismissFriction(doc, ['f3']);
  }, file);
  assert.throws(() => updateWork((doc) => linkFriction(doc, 'w1', ['f1']), file), /w1 is not a fix/);
  assert.throws(() => updateWork((doc) => linkFriction(doc, 'w7', ['f9']), file), /No friction entry f9/);
  assert.throws(() => updateWork((doc) => dismissFriction(doc, []), file), /Name the friction entries/);
  assert.equal(describeFrictionStatus((await tick(day + 25 * 3_600_000)).friction), 'fixing in w7 (task rex-goals-build): Let siblings ask each other [f1, f2]');
  updateWork((doc) => changeWork(doc, 'w7', { state: 'done', pr: 'https://github.com/jal-co/dotfiles/pull/1' }, '2026-12-16T10:00:00.000Z'), file);
  assert.equal(describeFrictionStatus((await tick(day + 50 * 3_600_000)).friction), 'fixed in w7 (https://github.com/jal-co/dotfiles/pull/1): Let siblings ask each other [f1, f2]');
  assert.deepEqual(openFriction(readWork(file)), [], 'a landed fix closes its friction after one report');
  assert.equal((await tick(day + 75 * 3_600_000)).friction, undefined);
  updateWork((doc) => { const row = logFriction(doc, { kind: 'relay', text: 'Carried a merge request between tasks again' }, '2026-12-17T09:00:00.000Z'); linkFriction(doc, 'w7', [row.id]); }, file);
  const regression = (await tick(day + 100 * 3_600_000)).friction;
  assert.match(describeFrictionStatus(regression), /^regression after w7 landed: Let siblings ask each other \[f4\]\nf4 2026-12-17 09:00 relay: Carried a merge request between tasks again$/);
  assert.equal(openFriction(readWork(file)).length, 1, 'a regression stays open until it is fixed again');
});

test('entries logged before friction had IDs are numbered on the next change', (context) => {
  const { file } = world(context);
  updateWork((doc) => { doc.friction = [{ kind: 'relay', text: 'old', at: '2026-12-14T10:00:00.000Z', reviewed: true }, { kind: 'stale', text: 'older open', at: '2026-12-14T11:00:00.000Z' }]; }, file);
  const row = updateWork((doc) => logFriction(doc, { kind: 'other', text: 'new' }), file).result;
  assert.equal(row.id, 'f3');
  assert.deepEqual(readWork(file).friction.map((entry) => entry.id), ['f1', 'f2', 'f3']);
  assert.deepEqual(frictionStatus(readWork(file)).unfiled.map((entry) => entry.id), ['f2', 'f3'], 'reviewed entries from before stay closed');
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

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-14T18:00:00Z');

function organizerWorld(context) {
  const w = world(context);
  const tasks = [
    { id: 'a', name: 'slack-approval-api', originCwd: '/coord', state: 'working', branch: 'jal/pltfrm-4479-tool-approval', updatedAt: NOW },
    { id: 'b', name: 'slack-identity-api', originCwd: '/coord', state: 'done', branch: 'jal/pltfrm-4488-linked-accounts', updatedAt: NOW - 3 * HOUR },
    { id: 'd', name: 'other-goal', originCwd: '/coord', state: 'working', updatedAt: NOW },
  ];
  const prs = [{ name: 'slack-identity-api', url: 'https://github.com/mastra-ai/platform/pull/7082', state: 'OPEN', checkedAt: '2' }, { name: 'slack-identity-api', url: 'https://github.com/mastra-ai/platform/pull/7001', state: 'CLOSED', checkedAt: '3' }];
  const facts = { tasks, prs, origin: '/coord', alive: () => true, outbox: new Map() };
  const run = (overrides = {}, now = NOW) => updateWork((doc) => organize(doc, { ...facts, ...overrides }, now), w.file).result;
  return { ...w, tasks, prs, facts, run };
}

test('the organizer links PRs and issues, adopts same-issue fixes, drops dead waits and logs each change', (context) => {
  const o = organizerWorld(context);
  updateWork((doc) => {
    addWork(doc, { title: 'Dropped spike', state: 'dropped' });
    changeWork(doc, 'w3', { dependsOn: ['w7'] });
    addWork(doc, { title: 'Docs for approvals', issue: 'pltfrm-4488' });
  }, o.file);
  assert.deepEqual(o.run(), []);
  const doc = readWork(o.file);
  assert.deepEqual(findWork(doc, 'w3').links, { task: 'slack-identity-api', pr: 'https://github.com/mastra-ai/platform/pull/7082', issue: 'PLTFRM-4488' });
  assert.equal(findWork(doc, 'w2').links.issue, 'PLTFRM-4479');
  assert.deepEqual(findWork(doc, 'w3').dependsOn, []);
  assert.deepEqual(findWork(doc, 'w1').members.map((member) => member.id), ['w2', 'w3'], 'issues linked this pass gather same-issue fixes on the next');
  assert.deepEqual(findWork(doc, 'w1').log.map((row) => row.text), [
    'linked w2 to PLTFRM-4479 from branch jal/pltfrm-4479-tool-approval',
    'linked w3 to https://github.com/mastra-ai/platform/pull/7082',
    'linked w3 to PLTFRM-4488 from branch jal/pltfrm-4488-linked-accounts',
    'w3 no longer waits on dropped w7',
  ]);
  o.run();
  assert.equal(readWork(o.file).entries.find((row) => row.id === 'w1').log.length, 5, 'only the adoption is new on the next pass');
  assert.match(findWork(readWork(o.file), 'w1').log.at(-1).text, /^added w8 Docs for approvals: same issue pltfrm-4488$/);
  assert.deepEqual(findWork(readWork(o.file), 'w1').members.map((member) => member.id), ['w2', 'w3', 'w8']);
});

test('a gone or long-idle agent with open work is one decision, dismissable, and clears itself when it runs again', (context) => {
  const o = organizerWorld(context);
  o.prs.length = 0;
  const decisions = o.run({ alive: (task) => task.id !== 'a', outbox: new Map([['slack-approval-api', 2]]) });
  assert.deepEqual(decisions, [
    'w2 Account linking: slack-approval-api is not running while w2 is open, and 2 follow-ups wait for it; resume it or drop the fix.',
    'w3 Attribute runs: slack-identity-api has been idle for over two hours with w3 open and no PR; nudge it or close the fix.',
  ]);
  assert.deepEqual(o.run({ alive: (task) => task.id !== 'a', outbox: new Map([['slack-approval-api', 2]]) }), [], 'said once');
  updateWork((doc) => changeWork(doc, 'w3', { dismissFlag: true }), o.file);
  assert.deepEqual(o.run({ alive: (task) => task.id !== 'a', outbox: new Map([['slack-approval-api', 2]]) }), [], 'a dismissed flag stays dismissed');
  o.run();
  const doc = readWork(o.file);
  assert.equal(findWork(doc, 'w2').flag, undefined);
  assert.equal(findWork(doc, 'w1').log.at(-1).text, 'w2: slack-approval-api is running again');
  o.tasks.splice(0, 1, { id: 'a', name: 'slack-approval-api', originCwd: '/coord', stashed: { at: 1 }, stopConfirmed: true });
  assert.deepEqual(o.run(), [], 'a stashed task is not a decision');
});

test('a goal whose fixes all landed or were dropped closes itself', (context) => {
  const o = organizerWorld(context);
  updateWork((doc) => { changeWork(doc, 'w2', { state: 'done' }); changeWork(doc, 'w3', { state: 'dropped' }); }, o.file);
  o.run();
  const goal = findWork(readWork(o.file), 'w1');
  assert.equal(goal.state, 'done');
  assert.equal(goal.log.at(-1).text, 'every fix landed or was dropped, so the goal is done');
});

test('the heartbeat files routine notes in the goal changelog, cleans up closed fixes without a PR, and reports only decisions', async (context) => {
  const o = organizerWorld(context);
  o.prs.length = 0;
  updateWork((doc) => {
    changeWork(doc, 'w2', { pr: 'https://github.com/mastra-ai/platform/pull/7000' });
    changeWork(doc, 'w6', { state: 'done' });
    addWork(doc, { title: 'Spike, closed', task: 'spike', state: 'dropped' });
    addWork(doc, { title: 'Old closed work', task: 'ancient', state: 'done' });
    addWork(doc, { title: 'Shared task, still open elsewhere', task: 'shared', state: 'done' });
    addWork(doc, { title: 'Shared open', task: 'shared' });
  }, o.file);
  updateWork((doc) => { findWork(doc, 'w8').updatedAt = '2026-11-01T00:00:00.000Z'; }, o.file);
  const cleaned = [];
  const clean = async (name) => { cleaned.push(name); return name === 'loner' ? { removed: 'Stopped. Removed.' } : { kept: 'it has commits that are on no remote' }; };
  const run = async (command, args) => {
    if (command === 'gh' && args[1] === 'view') return JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-14T14:33:26Z', mergeCommit: { oid: 'b81c' } });
    throw new Error(`unexpected ${command}`);
  };
  const result = await beat({ file: o.file, run, now: NOW, organizer: { facts: () => o.facts, clean } });
  assert.deepEqual(result.notes, ['w6 Loose fix: cleaned up loner.']);
  assert.deepEqual(cleaned.sort(), ['loner', 'spike']);
  assert.deepEqual(result.decisions, [
    'w3 Attribute runs: slack-identity-api has been idle for over two hours with w3 open and no PR; nudge it or close the fix.',
    'w7 Spike, closed is closed, but spike\'s checkout was kept: it has commits that are on no remote.',
  ]);
  const doc = readWork(o.file);
  assert.equal(findWork(doc, 'w1').log[0].text, 'w2 Account linking: PR #7000 merged, marked done.');
  assert.deepEqual([findWork(doc, 'w6').cleanup, findWork(doc, 'w7').cleanup, findWork(doc, 'w8').cleanup], ['removed', 'kept: it has commits that are on no remote', undefined]);
  const again = await beat({ file: o.file, run, now: NOW + HOUR, organizer: { facts: () => o.facts, clean } });
  assert.deepEqual([again.decisions, cleaned.length], [[], 2], 'each closed fix is tried once');
});

const CORE = 'https://github.com/mastra-ai/mastra/pull/33123';
const BUMP = 'https://github.com/mastra-ai/platform/pull/7032';

function batchWorld(context) {
  const w = world(context);
  updateWork((doc) => {
    changeWork(doc, 'w2', { pr: CORE });
    const other = addWork(doc, { title: 'Caleb\'s core change', goal: 'w1' });
    const batch = addWork(doc, { kind: 'batch', title: 'One core release', package: '@mastra/core', downstream: 'platform', pr: BUMP, members: ['w2', other.id] });
    changeWork(doc, 'w3', { dependsOn: [batch.id] });
  }, w.file);
  return w;
}

test('a fix waiting on a batch names the package batch and each member PR\'s live state', async (context) => {
  const { file, sent } = batchWorld(context);
  const views = { 33123: { state: 'OPEN', isDraft: false, reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [{ conclusion: 'SUCCESS' }, { state: 'PENDING' }] } };
  const run = async (command, args) => {
    if (command === 'gh' && args[1] === 'view') return JSON.stringify(views[args[2]] ?? { state: 'OPEN' });
    if (command === 'npm') throw new Error('offline');
    return '[]';
  };
  assert.match(describeWork(readWork(file), findWork(readWork(file), 'w3')), /blocked by: waits on @mastra\/core batch w8: #33123 \(not checked yet\), w7 \(no PR yet\)$/);
  await beat({ file, run, now: Date.parse('2026-12-14T16:30:00Z') });
  assert.deepEqual(findWork(readWork(file), 'w2').prState, { state: 'OPEN', review: 'REVIEW_REQUIRED', checks: 'running' });
  assert.match(describeWork(readWork(file), findWork(readWork(file), 'w1')), /2\. w3 \[blocked\] Attribute runs \(task slack-identity-api\); waits on @mastra\/core batch w8: #33123 \(open, review required, checks running\), w7 \(no PR yet\)/);
  updateWork((doc) => { changeWork(doc, 'w2', { state: 'done' }); changeWork(doc, 'w7', { state: 'done' }); }, file);
  assert.match(describeWork(readWork(file), findWork(readWork(file), 'w3')), /waits on @mastra\/core batch w8: every PR merged, waiting for a release that includes them/);
  assert.equal(sent.length, 0);
});

test('a batch release that carries every member wakes the downstream PR owner once', async (context) => {
  const { file } = batchWorld(context);
  updateWork((doc) => {
    changeWork(doc, 'w2', { state: 'done' }); changeWork(doc, 'w7', { state: 'done', pr: 'https://github.com/mastra-ai/mastra/pull/33200' });
    addWork(doc, { title: 'Bump core in Platform', goal: 'w1', task: 'slack-approval-api', pr: BUMP });
  }, file);
  const woken = [];
  let outcome = 'busy';
  const wake = async (task, text) => { woken.push([task, text]); return outcome; };
  const tick = () => beat({ file, run: async () => { throw new Error('offline'); }, wake, now: Date.parse('2026-12-14T16:30:00Z') });
  await tick();
  assert.deepEqual(woken, [], 'nothing before the release is recorded');
  updateWork((doc) => recordRelease(doc, 'w8', { version: '1.90.0-alpha.7', evidence: 'changelog lists #33123 and #33200', included: ['w2', 'w7'] }), file);
  await tick();
  assert.equal(woken.length, 1);
  assert.equal(findWork(readWork(file), 'w8').woke, undefined, 'a busy owner is asked again');
  outcome = 'sent';
  const { notes } = await tick();
  assert.match(woken[1][1], /^@mastra\/core 1\.90\.0-alpha\.7 is out and carries every PR in batch w8: #33123 \(merged\), #33200 \(merged\)\. Bump @mastra\/core to 1\.90\.0-alpha\.7 in platform on https:\/\/github\.com\/mastra-ai\/platform\/pull\/7032 now/);
  assert.deepEqual([woken[1][0], notes.at(-1)], ['slack-approval-api', 'w8: 1.90.0-alpha.7 carries the whole batch; told slack-approval-api to bump it downstream.']);
  await tick();
  assert.equal(woken.length, 2, 'once per release');
  assert.deepEqual(batchWakes(readWork(file)), []);
});

test('rex_sibling status shows a goal task its plan with the batch it waits on', async (context) => {
  const { file } = batchWorld(context);
  const done = await handleSibling(parseSibling({ from: 'b', kind: 'status' }), { tasks, origin: '/coord', deliver: async () => 'sent', file });
  assert.equal(done.ok, true);
  assert.match(done.text, /^w1 goal \[open\] Slack approvals\n {2}landing plan:/);
  assert.match(done.text, /w3 \[blocked\] Attribute runs \(task slack-identity-api\); waits on @mastra\/core batch w8/);
});
