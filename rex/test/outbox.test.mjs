import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUSY, combined, flushFollowUps, holdFollowUp, pendingFollowUps, queueFollowUp } from '../src/outbox.ts';

const ids = (root) => pendingFollowUps(root)[0].files.map((file) => file.split('/').at(-1).slice(0, -5));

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

test('a busy answer keeps them and backs off; any other failure reports them once with their IDs and keeps them', async (context) => {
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
  await w.flush({ held, now: 200_000 });
  const [id] = ids(w.root);
  assert.deepEqual(w.reports.map(([task, text, entries]) => [task.id, text, entries]), [['new', 'This task is not safely attached.', [{ id, message: 'Merge main.' }]]]);
  assert.equal(pendingFollowUps(w.root)[0].messages.length, 1, 'kept, not lost');
  w.answer({ ok: true, text: 'dispatched' });
  await w.flush({ held, now: 400_000 });
  assert.equal(w.sent.at(-1)[1], 'Merge main.');
  assert.deepEqual(readdirSync(join(w.root, 'slack-identity-api')), [], 'delivered, with its report record cleared');
});

test('follow-ups for a task that cannot take them are reported once with the task and message IDs, then delivered when it can', async (context) => {
  const w = world(context);
  w.tasks[1].state = 'idle';
  let blocked = 'slack-identity-api (new): its agent process is alive but its tab is gone. Next: stash it.';
  const flush = (now) => w.flush({ held: new Map(), now, blocked: () => blocked });
  queueFollowUp('slack-identity-api', 'Merge main.', w.root);
  queueFollowUp('slack-identity-api', 'Then push.', w.root);
  await flush(1);
  await flush(2);
  assert.deepEqual(w.sent, [], 'never sent while blocked');
  assert.equal(w.reports.length, 1, 'one report');
  const [[task, text, entries]] = w.reports;
  assert.equal(task.id, 'new');
  assert.equal(text, blocked);
  assert.deepEqual(entries.map((entry) => entry.id), ids(w.root));
  queueFollowUp('slack-identity-api', 'And rebase.', w.root);
  await flush(3);
  assert.deepEqual(w.reports[1][2].map((entry) => entry.message), ['And rebase.'], 'a later message is reported alone');
  blocked = undefined;
  await flush(4);
  assert.equal(w.sent.length, 1);
  assert.deepEqual(pendingFollowUps(w.root), []);
});

test('feedback held for an unreachable task is reported once per outage, and the outbox does not report it again', async (context) => {
  const w = world(context);
  assert.equal(holdFollowUp('slack-identity-api', 'Review from coderabbit.', w.root), true);
  assert.equal(holdFollowUp('slack-identity-api', 'Check lint failed.', w.root), false);
  await w.flush({ blocked: () => 'not attached' });
  assert.deepEqual(w.reports, []);
  w.tasks[1].state = 'idle';
  await w.flush();
  assert.equal(w.sent.length, 1);
  assert.equal(holdFollowUp('slack-identity-api', 'Another review.', w.root), true, 'a new outage is reported again');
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
