import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviveOwner } from '../src/revive.ts';

const row = { name: 'org-mfa-api', url: 'https://github.com/mastra-ai/platform/pull/7089', checkout: '/w/mfa', branch: 'jal/mfa' };
const world = (records, { probe = 'crashed', resumed = { ok: true, text: 'resumed' }, launched = { ok: true, text: 'launched' }, exists = true } = {}) => {
  const calls = [];
  return {
    calls,
    run: () => reviveOwner({
      row, message: 'New feedback on your PR: coderabbitai commented: rename this', records,
      probe: () => probe, exists: () => exists,
      resume: async (record) => { calls.push(['resume', record.id]); return resumed; },
      launch: async (params) => { calls.push(['launch', params]); return launched; },
      queue: (name, message) => calls.push(['queue', name, message]),
    }),
  };
};

test('a crashed owner is resumed in place and gets the feedback once it is idle', async () => {
  const w = world([{ id: 'old', name: 'org-mfa-api', stopConfirmed: true, updatedAt: 1 }, { id: 'new', name: 'org-mfa-api', sessionFile: '/s.jsonl', updatedAt: 2 }]);
  assert.deepEqual(await w.run(), { ok: true, text: 'resumed org-mfa-api; the feedback is delivered once it is idle' });
  assert.deepEqual(w.calls, [['resume', 'new'], ['queue', 'org-mfa-api', 'New feedback on your PR: coderabbitai commented: rename this']]);
});

test('a stopped owner is relaunched in its existing checkout with the feedback, the PR and its earlier session', async () => {
  const w = world([{ id: 'old', name: 'org-mfa-api', stopConfirmed: true, sessionFile: '/sessions/old.jsonl', updatedAt: 2 }]);
  assert.deepEqual(await w.run(), { ok: true, text: 'relaunched org-mfa-api in /w/mfa with the feedback' });
  const [[verb, params]] = w.calls;
  assert.equal(verb, 'launch');
  assert.deepEqual([params.name, params.cwd, params.worktree], ['org-mfa-api', '/w/mfa', undefined], 'no worktree, so a dev server in the checkout does not block it');
  assert.match(params.task, /picking up PR https:\/\/github\.com\/mastra-ai\/platform\/pull\/7089 again/);
  assert.match(params.task, /Work in \/w\/mfa on branch jal\/mfa; do not create another checkout or branch\. Your earlier conversation is \/sessions\/old\.jsonl/);
  assert.match(params.task, /coderabbitai commented: rename this/);
  assert.match(params.task, /ask_user_question/);
});

test('stashed, unverifiable or checkout-less owners are left alone and the reason is reported', async () => {
  assert.deepEqual(await world([{ id: 'a', name: 'org-mfa-api', stashed: { at: 1 }, stopConfirmed: true }]).run(), { ok: false, text: 'org-mfa-api is stashed, so it was left alone' });
  assert.match((await world([{ id: 'a', name: 'org-mfa-api' }], { probe: 'unknown' }).run()).text, /could not be confirmed stopped/);
  assert.match((await world([{ id: 'a', name: 'org-mfa-api', stopConfirmed: true }], { exists: false }).run()).text, /checkout \/w\/mfa is gone/);
  assert.match((await world([], {}).run()).text, /no task record/);
  const refused = world([{ id: 'a', name: 'org-mfa-api', stopConfirmed: true }], { launched: { ok: false, text: 'Persistent specialist cap (8) reached' } });
  assert.deepEqual(await refused.run(), { ok: false, text: 'relaunching org-mfa-api failed: Persistent specialist cap (8) reached' });
});
