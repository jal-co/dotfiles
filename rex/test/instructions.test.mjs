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
