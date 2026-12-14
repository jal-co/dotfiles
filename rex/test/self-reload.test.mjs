import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catchesRestart, commandCenters, committedRevision, restartCommandCenters } from '../src/self-reload.ts';

test('a reload is due only for a new commit that touched Rex, never while Rex has uncommitted changes', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rex-self-reload-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rex = join(root, 'rex');
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  git('init', '-q');
  execFileSync('mkdir', ['-p', rex]);
  writeFileSync(join(rex, 'a.ts'), '1');
  writeFileSync(join(root, 'other'), '1');
  git('add', '.'); git('commit', '-q', '-m', 'one');
  const first = committedRevision(rex);
  assert.match(first, /^[0-9a-f]{40}$/);
  writeFileSync(join(root, 'other'), '2');
  git('commit', '-q', '-am', 'outside rex');
  assert.equal(committedRevision(rex), first, 'a commit outside Rex is not a Rex change');
  writeFileSync(join(rex, 'a.ts'), 'half-written');
  assert.equal(committedRevision(rex), undefined, 'uncommitted Rex edits block the reload');
  git('commit', '-q', '-am', 'two');
  assert.notEqual(committedRevision(rex), first);
  assert.equal(committedRevision(join(root, 'missing')), undefined);
});

test('only command centers that catch SIGUSR2 are signalled; older ones are reported, not killed', () => {
  const status = (mask) => () => `Name:\tnode\nSigCgt:\t${mask}\n`;
  assert.equal(catchesRestart(1, status('0000000000000800')), true);
  assert.equal(catchesRestart(1, status('0000000000004202')), false);
  assert.equal(catchesRestart(1, () => { throw new Error('gone'); }), false);
  const signalled = [];
  const result = restartCommandCenters({ pids: [10, 11, 12], caught: (pid) => pid !== 11, signal: (pid) => { if (pid === 12) throw new Error('exited'); signalled.push(pid); } });
  assert.deepEqual(result, { restarted: [10], old: [11] });
  assert.deepEqual(signalled, [10]);
});

test('a real process that installed the handler is recognized from /proc', { skip: process.platform !== 'linux' }, async (t) => {
  const child = spawn(process.execPath, ['-e', "process.on('SIGUSR2', () => {}); console.log('ready'); setInterval(() => {}, 1000);"], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  await new Promise((resolve) => child.stdout.once('data', resolve));
  assert.equal(catchesRestart(child.pid), true);
  const plain = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000);"], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => plain.kill());
  await new Promise((resolve) => plain.stdout.once('data', resolve));
  assert.equal(catchesRestart(plain.pid), false);
});

test('only node running the command center script counts, not a shell that mentions it', () => {
  const argv = { 10: ['/usr/bin/node', '/home/j/dotfiles/rex/src/linear-tui.mjs'], 11: ['/bin/bash', '-c', 'grep rex/src/linear-tui.mjs'], 12: ['node', '/home/j/dotfiles/rex/src/linear-tui.mjs'] };
  assert.deepEqual(commandCenters({ list: () => '10\n11\n12\n13\n', argv: (pid) => argv[pid] ?? (() => { throw new Error('gone'); })() }), [10, 12]);
  assert.deepEqual(commandCenters({ list: () => { throw new Error('none'); } }), []);
});
