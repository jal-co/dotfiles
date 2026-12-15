import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FOLLOW_UP_MARK, registerFollowUpGuard, repeats } from '../src/follow-up.ts';

const REPORT = 'Done. Auto Permissions now applies the standing task permission, so task agents commit and push on their own branch without prompting. Commit ced44f5, tests pass in pi-auto-permissions.';

function guard() {
  const handlers = new Map();
  registerFollowUpGuard({ on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]) });
  const emit = (name, event = {}) => (handlers.get(name) ?? []).map((handler) => handler(event)).find(Boolean);
  const run = (text, { tools = [], prompt } = {}) => {
    if (prompt) emit('input', { text: prompt, source: 'extension' });
    emit('agent_start');
    emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text }] } });
    const blocked = [...tools, 'subagent_done'].map((toolName) => emit('tool_call', { toolName })).find(Boolean);
    const settle = emit('agent_before_settle', { outcome: 'completed', entries: [] });
    emit('agent_settled');
    return { blocked, settle };
  };
  return { run };
}

test('a reply that only rewords the earlier report is not an answer', () => {
  assert.equal(repeats(`To recap: ${REPORT}`, REPORT), true);
  assert.equal(repeats('Declined: gating gh pr merge belongs in the coordinator rules, not Auto Permissions, because merges always need Justin and the coordinator already refuses them.', REPORT), false);
  assert.equal(repeats('Nothing to do.', REPORT), false, 'too short to judge');
});

test('a marked follow-up answered with the earlier report is blocked once; real work or a decline goes through', () => {
  const g = guard();
  assert.equal(g.run(REPORT).blocked, undefined, 'the first report is never a repeat');
  const follow = `${FOLLOW_UP_MARK}\n\nAlso gate gh pr merge and git reset --hard.`;
  const repeated = g.run(REPORT, { prompt: follow });
  assert.match(repeated.blocked.reason, /repeats your earlier report/);
  assert.equal(repeated.settle, undefined, 'one nudge per follow-up');
  assert.equal(g.run(REPORT, { prompt: follow, tools: ['bash'] }).blocked, undefined, 'it did work this time');
  assert.equal(g.run(REPORT, { prompt: 'Justin typed this in the tab' }).blocked, undefined, 'only coordinator follow-ups are marked');
});

test('without subagent_done, the repeat is caught before the turn settles', () => {
  const handlers = new Map();
  registerFollowUpGuard({ on: (name, handler) => handlers.set(name, handler) });
  const emit = (name, event = {}) => handlers.get(name)?.(event);
  emit('agent_start'); emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: REPORT }] } }); emit('agent_settled');
  emit('input', { text: `${FOLLOW_UP_MARK}\n\nGate rebase too.`, source: 'extension' });
  emit('agent_start'); emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: REPORT }] } });
  const settle = emit('agent_before_settle', { outcome: 'completed', entries: [] });
  assert.equal(settle.continue, true);
  assert.match(settle.entries[0].content, /Act on the follow-up now/);
});
