import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { coordinatorInstructions } from '../src/instructions.ts';

const agents = readFileSync(new URL('../coordinator/AGENTS.md', import.meta.url), 'utf8');

test('coordinator replies give one-line status, one recommended question and no side threads', () => {
  for (const text of [coordinatorInstructions, agents]) {
    assert.match(text, /current status in one line/);
    assert.match(text, /at most one question/);
    assert.match(text, /recommended answer first/);
    assert.match(text, /side threads? he did not ask about/);
  }
});

test('coordinator states a pending decision and a task status once', () => {
  for (const text of [coordinatorInstructions, agents]) {
    assert.match(text, /State a pending decision once/);
    assert.match(text, /still waiting on X" only when he asks/);
    assert.match(text, /ready or done status without new evidence/);
    assert.match(text, /Relay a routine task result once|relay a routine task result once/);
  }
});
