import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUSY, combined, flushFollowUps, pendingFollowUps, queueFollowUp } from '../src/outbox.ts';

function world(context) {
  const root = mkdtempSync(join(tmpdir(), 'rex-outbox-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const tasks = [
    { id: 'old', name: 'slack-identity-api', originCwd: '/coord', stopConfirmed: true, state: 'stopped', updatedAt: 1 },
    { id: 'new', logicalId: 'new', name: 'slack-identity-api', originCwd: '/coord', state: 'working', updatedAt: 2 },
  ];
  const sent = [];
  const reports = [];
  let answer = { ok: true, text: 'dispatched' };
  const flush = (options = {}) => flushFollowUps({ tasks, origin: '/coord', root, ready: (task) => ['done', 'idle'].includes(task.state), send: async (task, message) => { sent.push([task.id, message]); return answer; }, report: (...args) => reports.push(args), ...options });
  return { root, tasks, sent, reports, flush, answer: (value) => { answer = value; } };
}

test('both busy answers are recognized', () => {
  assert.ok(BUSY.test('Persistent specialist "x" is busy or stopped; task t was rejected-busy. Resend after the pending result.'));
  assert.ok(BUSY.test('Recovered specialist is busy and already has queued follow-up abc; nothing more was queued'));
  assert.ok(!BUSY.test('This task is not safely attached.'));
});

test('follow-ups for a busy task wait durably and reach its live record together, in order, once it is idle', async (context) => {
  const w = world(context);
  assert.equal(queueFollowUp('slack-identity-api', 'Also handle DM approvals.', w.root), 1);
  assert.equal(queueFollowUp('slack-identity-api', 'And rename the flag.', w.root), 2);
  assert.throws(() => queueFollowUp('../x', 'y', w.root), /Cannot queue/);
  await w.flush();
  assert.deepEqual(w.sent, [], 'nothing is sent while it works');
  w.tasks[1].state = 'done';
  await w.flush();
  assert.deepEqual(w.sent, [['new', combined(['Also handle DM approvals.', 'And rename the flag.'])]]);
  assert.match(w.sent[0][1], /^Follow-ups that waited while you were busy, in the order they were sent:\n\n1\. Also handle DM approvals\.\n\n2\. And rename the flag\.$/);
  assert.deepEqual(pendingFollowUps(w.root), []);
  queueFollowUp('slack-identity-api', 'One more.', w.root);
  await w.flush();
  assert.equal(w.sent.at(-1)[1], 'One more.', 'a single follow-up is sent as written');
});

test('a busy answer keeps them and backs off; any other failure reports them once and clears them', async (context) => {
  const w = world(context);
  w.tasks[1].state = 'idle';
  queueFollowUp('slack-identity-api', 'Merge main.', w.root);
  w.answer({ ok: false, text: 'task t was rejected-busy' });
  const held = new Map();
  await w.flush({ held, now: 1000 });
  await w.flush({ held, now: 2000 });
  assert.equal(w.sent.length, 1, 'backed off after a busy answer');
  assert.equal(pendingFollowUps(w.root)[0].messages.length, 1);
  w.answer({ ok: false, text: 'This task is not safely attached.' });
  await w.flush({ held, now: 40_000 });
  assert.deepEqual(w.reports, [['slack-identity-api', 'This task is not safely attached.', ['Merge main.']]]);
  assert.deepEqual(readdirSync(join(w.root, 'slack-identity-api')), []);
});

test('follow-ups for a task with no live record wait until it is resumed under the same name', async (context) => {
  const w = world(context);
  w.tasks.splice(1, 1);
  queueFollowUp('slack-identity-api', 'Merge main.', w.root);
  await w.flush();
  assert.equal(w.sent.length, 0);
  w.tasks.push({ id: 'resumed', name: 'slack-identity-api', originCwd: '/coord', state: 'idle', updatedAt: 3 });
  await w.flush();
  assert.deepEqual(w.sent, [['resumed', 'Merge main.']]);
});
