import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'rex-next-'));
const origin = join(home, 'rex-coord');
mkdirSync(origin);
writeFileSync(join(home, 'hosts.json'), JSON.stringify({ order: ['b1'], hosts: { b1: { ssh: 'b1', hostname: 'b1' } } }));
mkdirSync(join(home, '.pi/agent/rex-agents'), { recursive: true });
writeFileSync(join(home, '.pi/agent/rex-agents/config.json'), JSON.stringify({ persistent: { maxAgents: 20 } }));
for (const repo of ['platform', 'docs']) {
  const path = join(home, 'dev', repo);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'README.md'), 'notes\n');
  execFileSync('sh', ['-c', 'git init -q && git add . && git -c user.name=t -c user.email=t@t commit -qm init'], { cwd: path });
}
Object.assign(process.env, {
  HOME: home, REX_HOST_NAME: 'b1', REX_HOSTS_CONFIG: join(home, 'hosts.json'), REX_COORDINATOR_CWD: origin,
  REX_LINEAR_CONFIG: join(home, 'linear.json'), REX_BIN: join(home, 'no-rex'), REX_TASK_ROOT: join(home, '.rex/tasks'),
});

const { createTestApp } = await import('tui');
const { TaskStore } = await import('../src/tasks.ts');
const { readWork } = await import('../src/work.ts');
const { LinearApp } = await import('../src/linear-tui.mjs');

const now = Date.now();
const task = (name, state, extra = {}) => new TaskStore().write({
  version: 1, id: `${name.replace(/[^a-z0-9-]/g, 'x')}-id`, logicalId: `${name}-id`, name, surface: 'session:t/block:t', sessionFile: join(home, `${name}.jsonl`),
  activityFile: join(home, `${name}.activity`), originCwd: origin, owner: { pid: 1 }, persistent: true, branch: `jal/${name}`,
  worktree: join(home, '.rex/worktrees/platform-0123456789ab', name), state, reason: '', updatedAt: new Date(now - 600_000).toISOString(), ...extra,
});
task('sidebar-details', 'blocked', { reason: 'Waiting for your answer: keep the old icon?' });
task('toast-overflow', 'working', { reason: 'bash' });
task('flaky-e2e', 'error', { reason: 'Agent process exited unexpectedly' });
task('漢字-labels', 'idle', { reason: 'Waiting for a task' });
task('old-run', 'stopped', { stopConfirmed: true });

function open(t, columns = 100, rows = 30) {
  const app = new LinearApp();
  const requests = [];
  app.request = (action, params) => requests.push([action, params]);
  const screen = createTestApp({ columns, rows, surfaces: false, view: (frame) => app.drawScreen(frame), keys: (key) => app.keys(key) });
  app.app = { redraw: () => screen.frame.redraw() };
  t.after(() => clearTimeout(app.fade));
  return { app, screen, requests, text: () => screen.screen().join('\n') };
}

const highlighted = (screen) => screen.screen().filter((_line, y) => screen.cell(0, y).inverse).map((line) => line.trim());
const selected = (app) => app.state.rows[app.state.cursor];

test('every view fits the terminal at every size, with the tab bar, the selected row highlighted and its keys at the bottom', (t) => {
  const { app, screen } = open(t);
  app.pollMachine = () => {};
  app.machine = { error: 'fixture machine', at: now };
  for (const [columns, rows] of [[60, 18], [80, 24], [160, 45]]) {
    screen.resize(columns, rows);
    for (const keys of [['1'], ['2'], ['2', 'right'], ['3'], ['4'], ['4', 'x'], ['4', 'j', 'j', 'j'], ['H'], ['H'], ['M'], ['M']]) {
      for (const key of keys) screen.press(key);
      const shown = screen.screen();
      const label = `${keys.join(' ')} at ${columns}x${rows}`;
      assert.equal(shown.length, rows, label);
      assert.match(shown[1], /Inbox/, label);
      assert.match(shown.at(-2), /\? keys {3}q quit$/, label);
      if (selected(app)?.kind === 'item') assert.ok(highlighted(screen)[0]?.includes(selected(app).title.slice(0, 12)), label);
    }
  }
});

test('the open tab is drawn by Tabs and Hidden or Machine leave no tab open', (t) => {
  const { screen } = open(t);
  screen.press('4');
  const at = screen.find('Tasks');
  assert.deepEqual([screen.cell(at.x, at.y).underline, screen.cell(screen.find('Today').x, at.y).dim], [true, true]);
  screen.press('H');
  assert.equal(screen.cell(at.x, at.y).underline, false);
});

test('arrows, j and k, home and end move the highlight between rows and skip section headers', (t) => {
  const { app, screen } = open(t);
  screen.press('4');
  const first = selected(app).key;
  screen.press('down');
  const second = selected(app).key;
  assert.notEqual(second, first);
  screen.press('k');
  assert.equal(selected(app).key, first);
  screen.press('j');
  assert.equal(selected(app).key, second);
  screen.press('end');
  assert.equal(selected(app).key, app.state.rows.filter((row) => row.kind === 'item').at(-1).key);
  assert.deepEqual(highlighted(screen).length, 2);
  screen.press('home');
  assert.equal(selected(app).key, first);
  screen.press('escape');
  assert.match(screen.screen().join('\n'), /Press q to quit\./);
});

test('a confirmation opens a dialog above the list that keeps its target in view, and takes enter only on its own', (t) => {
  const { app, screen, requests, text } = open(t, 80, 24);
  screen.press('1');
  assert.equal(selected(app).id, 'sidebar-details');
  screen.press('d');
  assert.match(text(), /╭ Stop sidebar-details\? ─/);
  assert.match(text(), /enter confirm {3}esc cancel/);
  assert.ok(screen.find(selected(app).title).y < screen.find('╭ Stop').y);
  screen.press('j');
  assert.equal(selected(app).id, 'sidebar-details', 'the list behind the dialog takes no keys');
  screen.input('\r\r');
  assert.deepEqual(requests, []);
  screen.press('enter');
  assert.deepEqual(requests, [['stop', { id: 'sidebar-details-id' }]]);
  assert.doesNotMatch(text(), /Stop sidebar-details\?/);
  screen.press('d');
  screen.press('escape');
  assert.equal(app.state.confirm, undefined);
  assert.match(text(), /Cancelled\./);
});

test('a prompt takes the focus, so command letters become text; enter submits trimmed text and esc or ctrl+c cancel', (t) => {
  const { app, screen, requests, text } = open(t);
  screen.press('4');
  screen.press('f');
  screen.type('dDzq');
  assert.deepEqual([app.state.confirm, requests], [undefined, []]);
  assert.match(text(), /filter the archive › dDzq/);
  screen.press('escape');
  assert.equal(app.state.prompt, undefined);
  assert.match(text(), /Cancelled\./);
  screen.press('j');
  assert.notEqual(app.state.cursor, -1, 'the list has the focus back');
  screen.press('f');
  screen.press('ctrl+c');
  assert.equal(app.state.prompt, undefined);
  screen.press('f');
  screen.type('  refunds ');
  screen.press('enter');
  assert.equal(app.state.archiveFilter, 'refunds');
  assert.match(text(), /archive filtered by “refunds”/);
});

test('queuing a fix writes the work queue through the same path as before', (t) => {
  const { screen, text } = open(t);
  screen.press('w');
  screen.type('Toast wraps on mobile');
  screen.press('enter');
  assert.deepEqual(readWork().entries.map((entry) => entry.title), ['Toast wraps on mobile']);
  assert.match(text(), /Queued w1\. Nothing was started/);
});

test('the coordinator editor keeps new lines from shift+enter and pastes, and enter sends', (t) => {
  const { screen, requests } = open(t, 80, 24);
  screen.press('c');
  const shown = screen.screen();
  assert.equal(shown.at(-7).trim(), 'Message the coordinator');
  assert.match(shown.at(-6), /^ {2}─{76}$/);
  assert.match(shown.at(-2), /^ {2}enter send {3}shift\+enter new line {3}esc cancel/);
  screen.type('first');
  screen.input('\u001b[13;2u');
  screen.input('\u001b[200~second\nthird\u001b[201~');
  screen.press('enter');
  assert.deepEqual(requests, [['message', { message: 'first\nsecond\nthird' }]]);
});

test('launching lists every candidate repository; arrows pick one, a path prompt types inside the dialog, and enter launches the pick', async (t) => {
  const { app, screen, requests, text } = open(t, 100, 30);
  screen.press('n');
  screen.type('Fix the toast');
  screen.press('enter');
  for (let wait = 0; wait < 100 && !app.state.confirm?.base; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
  screen.settle();
  assert.match(text(), /╭ Launch fix-toast on b1 ─/);
  assert.ok(screen.find(' platform') && screen.find(' docs'));
  assert.match(text(), /esc cancel/);
  const first = app.state.confirm.choices[0].name;
  screen.press('down');
  const pick = app.state.confirm.choices[1];
  assert.notEqual(pick.name, first);
  const top = screen.find('╭ Launch').y;
  const y = screen.screen().findIndex((line, index) => index > top && line.includes(` ${pick.name} `));
  assert.equal(screen.cell(screen.screen()[y].indexOf(pick.name), y).inverse, true);
  assert.match(text(), /your pick/);
  screen.press('t');
  screen.type('dq');
  assert.equal(app.state.confirm.kind, 'launch');
  assert.match(text(), /repository path › .*dq/);
  screen.press('escape');
  assert.equal(app.state.prompt, undefined);
  assert.equal(app.state.confirm.kind, 'launch');
  screen.press('enter');
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], 'launch');
  assert.ok(JSON.stringify(requests[0][1]).includes(pick.path));
});

test('the key list opens in a dialog, scrolls with the arrows when it does not fit, and any other key closes it', (t) => {
  const { app, screen, text } = open(t, 80, 18);
  screen.press('?');
  assert.match(text(), /╭ Keys ─/);
  assert.match(text(), /any other key closes/);
  screen.press('down');
  assert.equal(app.state.help, true);
  screen.press('x');
  assert.equal(app.state.help, false);
  assert.doesNotMatch(text(), /╭ Keys/);
});

test('key releases are ignored and q quits through stop', (t) => {
  const { app, screen } = open(t);
  screen.press('4');
  const cursor = app.state.cursor;
  screen.input('\u001b[106;1:3u');
  assert.equal(app.state.cursor, cursor);
  const exit = mock.method(process, 'exit', () => {});
  t.after(() => exit.mock.restore());
  let stopped = 0;
  app.stop = () => { stopped += 1; };
  screen.press('q');
  assert.equal(stopped, 1);
  assert.deepEqual(exit.mock.calls.map((call) => call.arguments), [[0]]);
});

test('an unreadable task registry is reported instead of drawn as empty', (t) => {
  const root = join(home, 'broken-tasks');
  mkdirSync(root);
  writeFileSync(join(root, 'broken-id.json'), '{not json');
  process.env.REX_TASK_ROOT = root;
  t.after(() => { process.env.REX_TASK_ROOT = join(home, '.rex/tasks'); });
  const { text } = open(t, 80, 24);
  assert.match(text(), /Task registry unreadable/);
});

test('the highlight fills the whole row, and the list stops highlighting behind the launch dialog and the key list', async (t) => {
  const { app, screen } = open(t, 80, 24);
  screen.press('4');
  const y = screen.find(selected(app).title).y;
  assert.deepEqual([screen.cell(79, y).inverse, screen.cell(79, y + 1).inverse], [true, true]);
  screen.press('?');
  assert.equal(highlighted(screen).length, 0);
  screen.press('x');
  screen.press('n');
  screen.type('Fix the toast');
  screen.press('enter');
  for (let wait = 0; wait < 100 && !app.state.confirm?.base; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
  screen.settle();
  assert.deepEqual(highlighted(screen), []);
});

test('a confirmation keeps every line on a short terminal by dropping its padding first', (t) => {
  const { app, screen, text } = open(t, 40, 12);
  screen.press('1');
  screen.press('d');
  const joined = screen.screen().map((line) => line.replace(/^[ │]+|[ │]+$/g, '')).join(' ');
  assert.match(joined, /agent slot is freed\./);
  assert.match(text(), /│ enter confirm {3}esc cancel/);
  assert.equal(app.state.confirm.kind, 'retire');
});
