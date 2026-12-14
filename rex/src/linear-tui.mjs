import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { align, center, Dialog, Input, Listbox, matchesShortcut, paint, runApp, ScrollArea, scrollIntoView, Tabs, Textarea, text, truncate, widthOf, wrap } from 'tui';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RexSurfaceProvider, callRex, rexBinary, surfaceTarget } from './provider.ts';
import { PullRequestStore } from './pull-request-watcher.ts';
import { orphanResults, requestRoot, requestState, submitRequest, REQUEST_TTL } from './requests.ts';
import { cleanText, TaskStore } from './tasks.ts';
import { addWork, batchOf, changeWork, readWork, updateWork, workFile } from './work.ts';
import { TaskHistory } from './history.ts';
import { RexWorktrees } from './worktrees.ts';
import { loadPersistentConfig } from '../host/maestro/core/config/persistent-config.ts';
import { getSubagentsConfigDir, getSubagentsConfigExamplePath } from '../host/pi-extension/subagents/config-path.ts';
import {
  SEARCH_TAB, TABS, TASKS_TAB, TODAY_TAB, applyProgramStatus, machineView, size, coordinatorAsk, buildView, capacityOf, checkoutOf, defaultBase, findIssues, hiddenView, inbox, issueBrief, issueReference, launchParams, linkedTask, live,
  createProject, directCheckout, loadLinear, moveCursor, partlyCleaned, readLinearConfig, saveRepository, slugFor, stashed, taskBrief, withoutHidden,
} from './linear.mjs';
import { confident, githubRepository, knownRepositories, rankRepositories } from './repositories.mjs';
import { busy, call, chooseHost, loadHosts, selfName, statuses, tasksOf } from './remote.mjs';
import { readMachineAsync, stopProcess } from './machine.mjs';

export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const MARGIN = '  ';
export const STATUS_FADE = 4_000;
const GAP = '   ';

export function ago(at, now) {
  const time = new Date(at ?? Number.NaN).getTime();
  if (!Number.isFinite(time)) return '';
  const minutes = Math.max(0, Math.floor((now - time) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  if (minutes < 30 * 1440) return `${Math.floor(minutes / 1440)}d ago`;
  return new Date(time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const pullNumber = (url) => `PR #${String(url).split('/').at(-1)}`;

function workMeta(item, now) {
  const { entry, blockers, included } = item.work;
  const batch = entry.kind === 'batch';
  const confirmed = batch && entry.release ? entry.members.filter((member) => member.included?.version === entry.release.version).length : 0;
  const steps = batch ? entry.steps.filter((step) => step.done).length : 0;
  return [
    item.agent.text.replace(/^[^\p{L}\p{N}\s]+\s+/u, ''),
    entry.flag ? `check: ${entry.flag.text}` : '',
    blockers.length > 1 ? `${blockers[0]} (+${blockers.length - 1} more)` : blockers[0] ?? '',
    batch && entry.release ? `${confirmed} of ${entry.members.length} confirmed in ${entry.release.version}` : '',
    batch ? `${steps}/${entry.steps.length} steps` : '',
    item.work.landed !== undefined ? `${item.work.landed}/${entry.members.length} landed` : '',
    included ? `in ${included}` : '',
    entry.links.pr ? pullNumber(entry.links.pr) : '',
    entry.opened?.length ? `+${entry.opened.length} more PR${entry.opened.length === 1 ? '' : 's'}` : '',
    entry.links.issue && !entry.links.issue.startsWith('https://') ? entry.links.issue : '',
    entry.links.task ? `task ${entry.links.task}` : '',
    ago(entry.updatedAt, now),
  ].filter(Boolean);
}

export function meta(item, now) {
  if (item.work) return workMeta(item, now);
  if (item.process) {
    const row = item.process;
    return [row.reason, row.tab && !row.reason.includes(row.tab) ? row.tab : '', size(row.rss), row.cpu >= 1 ? `${Math.round(row.cpu)}% CPU` : '', `started ${ago(row.startedAt, now)}`, row.cwd && !row.reason.includes(row.cwd) ? row.cwd : ''].filter(Boolean);
  }
  if (item.coordinator) return [item.coordinator.dialog ? 'waiting on a confirmation in its tab' : 'waiting for your answer'];
  if (item.archive) return [`archived ${ago(item.archive.archivedAt, now)}`, cleanText(item.archive.branch ?? ''), item.archive.pullRequests?.[0] ? pullNumber(item.archive.pullRequests[0]) : ''].filter(Boolean);
  const { task, pr, issue } = item;
  if (stashed(task)) return [`stashed ${ago(task.stashed.at, now)}`, item.kept, pr && !item.id.startsWith('#') ? pullNumber(pr.url) : ''].filter(Boolean);
  const reason = live(task) && task.state !== 'done' && task.reason ? cleanText(task.reason) : partlyCleaned(task) ? cleanText(task.forced.kept.join(' ')) : '';
  return [
    item.agent.text.replace(/^[^\p{L}\p{N}\s]+\s+/u, '') || issue?.state.name || task?.state || '',
    reason !== item.title ? reason : '',
    pr && !item.id.startsWith('#') ? pullNumber(pr.url) : '',
    pr?.state === 'OPEN' && pr.ci ? pr.ci : '',
    ago(task?.updatedAt ?? item.remote?.updatedAt ?? pr?.mergedAt ?? issue?.completedAt, now),
  ].filter(Boolean);
}

const HELP = [
  ['↑ ↓  j k', 'move'],
  ['tab  1-4', 'switch tabs'],
  ['← →', 'brief or list on Today'],
  ['enter', 'focus, open PR or launch'],
  ['n', 'new task from a goal'],
  ['w', 'queue a fix from one sentence; starts nothing'],
  ['b  m  space', 'Tasks: new batch, move a fix, check off'],
  ['/', 'search or paste a link'],
  ['c', 'type to the coordinator'],
  ['s', 'message the selected agent'],
  ['u', 'resume a crashed or stashed agent'],
  ['z', 'stash: stop the agent, keep everything to resume later'],
  ['d', 'stop or retire the agent; in Machine, stop a stale process'],
  ['D', 'stop, remove checkout'],
  ['F', 'force clean up a stuck task, best effort'],
  ['a', 'clean up all merged'],
  ['h', 'hide, or unhide in Hidden'],
  ['H  M', 'open or close Hidden, or Machine: CPU, memory, stale processes'],
  ['N', 'launch: start a new project in ~/dev'],
  ['enter', 'archived task: reopen the conversation'],
  ['v  f', 'archived task: read the transcript; on Tasks, filter the archive'],
  ['y', 'answer the coordinator yes'],
  ['K', 'keep a merged task, no cleanup'],
  ['o', 'open PR or Linear issue'],
  ['l', 'open the Linear issue'],
  ['r', 'refresh Linear and tasks'],
  ['x', 'Issues: show the backlog; Tasks: show stopped, archived and done work'],
  ['?', 'show or hide this list'],
  ['q  ctrl+c', 'quit'],
  ['esc', 'cancel; never quits'],
];

export function legend(state) {
  if (state.help) return [['any key', 'close this list']];
  if (state.prompt?.kind === 'editor') return [['enter', state.prompt.verb ?? 'send'], ['shift+enter', 'new line'], ['esc', 'cancel']];
  if (state.prompt) return [['enter', state.prompt.verb ?? 'submit'], ['esc', 'cancel']];
  if (state.confirm?.kind === 'retire') return [['enter', 'confirm'], ['esc', 'cancel']];
  if (state.confirm?.kind === 'cleanup') return [['enter', 'clean up'], ['p', 'keep uncommitted work as a commit'], ['esc', 'cancel']];
  if (state.confirm?.kind === 'force') return [['enter', 'force clean up'], ...(state.confirm.checkout ? [['p', 'keep uncommitted work as a commit']] : []), ['esc', 'cancel']];
  if (state.confirm) return [['enter', 'launch'], ['tab', 'other repo'], ['N', 'new project'], ['t', 'type a path'], ['e', 'edit brief'], ['esc', 'cancel']];
  const selected = state.rows?.[state.cursor];
  const item = selected?.kind === 'item' ? selected : undefined;
  if (state.hiddenView) return [...(item ? [['h', 'unhide']] : []), ['H', 'back'], ['?', 'keys'], ['q', 'quit']];
  if (state.machineView) return [...(item ? actionsFor(item, state.records ?? [], state.cleanupFailed) : []), ['M', 'back'], ['r', 'refresh'], ['?', 'keys'], ['q', 'quit']];
  const actions = item ? actionsFor(item, state.records ?? [], state.cleanupFailed) : [];
  const tasks = state.tab === TASKS_TAB;
  const globals = [['n', 'new'], ['w', 'queue fix'], ...(tasks ? [['b', 'new batch']] : []), ...(tasks && state.more?.[TASKS_TAB] ? [['f', 'filter archive']] : []), ['/', 'search'], ['c', 'coordinator'], ['H', 'hidden'], ['M', 'machine'], ['r', 'refresh'], ['?', 'keys'], ['q', 'quit']];
  return [...actions, ...globals.filter(([key]) => !actions.some(([taken]) => taken === key))];
}

export function enterAction(item) {
  if (item.work?.step) return item.work.done ? 'uncheck' : 'check';
  if (item.work) return item.work.entry.kind === 'fix' ? 'start' : item.work.status === 'ready' ? 'land' : 'ask about it';
  if (item.archive) return 'recall';
  if (item.coordinator) return item.coordinator.dialog ? 'open coordinator' : 'answer';
  if (item.approval) return 'approve cleanup';
  if (stashed(item.task)) return 'resume';
  if (live(item.task)) return item.task.state === 'blocked' ? 'answer' : 'focus';
  if (item.pr) return 'open PR';
  if (item.issue && !['completed', 'canceled'].includes(item.issue.state.type)) return 'launch';
  if (item.issue) return 'open issue';
  return undefined;
}

function workActions(item) {
  const { entry, step, done } = item.work;
  if (step) return [['enter', done ? 'uncheck' : 'check'], ['h', 'hide']];
  return [
    ...(entry.state === 'dropped' ? [] : [['enter', enterAction(item)], ['space', entry.state === 'done' ? 'reopen' : 'done']]),
    ...(entry.kind === 'fix' && entry.state !== 'dropped' ? [['m', 'batch']] : []),
    ...(entry.flag ? [['K', 'not it']] : []),
    entry.state === 'dropped' ? ['u', 'reopen'] : ['d', 'drop'],
    ...(workLink(item) ? [['o', entry.links.pr || entry.flag?.pr ? 'PR' : 'issue']] : []),
    ['h', 'hide'],
  ];
}

export function workLink(item, issues = []) {
  const { pr, issue } = item.work.entry.links;
  if (pr || item.work.entry.flag?.pr) return pr ?? item.work.entry.flag.pr;
  if (issue?.startsWith('https://')) return issue;
  return issues.find((row) => row.identifier === issue?.toUpperCase())?.url;
}

export function workDraft(item) {
  const { entry, status } = item.work;
  if (entry.kind === 'fix') return `Start ${entry.id}: ${entry.title}`;
  return status === 'ready' ? `Land ${entry.id}: ${entry.title}` : `What is left before ${entry.id} (${entry.title}) can land?`;
}

export function actionsFor(item, records, cleanupFailed = new Set()) {
  if (item.work) return workActions(item);
  if (item.process) return [['enter', 'full command'], ...(['stale', 'unsure'].includes(item.process.status) ? [['d', 'stop']] : []), ['h', 'hide']];
  if (item.coordinator) return [['enter', enterAction(item)], ...(item.coordinator.ask ? [['y', 'yes']] : []), ['h', 'hide']];
  if (item.remote) return [...(item.remote.state === 'stopped' ? [] : [['s', 'send'], ['d', 'stop']]), ['h', 'hide']];
  if (item.approval) return [['enter', 'approve cleanup'], ['K', 'keep, no cleanup'], ['F', 'force clean up'], ['o', 'PR'], ...(item.issue ? [['l', 'Linear']] : []), ['h', 'hide']];
  if (item.archive) return [['enter', 'recall'], ['v', 'view transcript'], ...(item.archive.pullRequests?.length ? [['o', 'PR']] : []), ...(item.issue ? [['l', 'Linear']] : []), ['h', 'hide']];
  const task = item.task;
  const running = live(task) && !['unknown', 'error'].includes(task.state);
  const checkout = checkoutOf(item);
  const cleanable = checkout && (task?.id ?? item.pr?.taskId) && records.some((record) => record.path === checkout && !record.removed);
  const forceable = task && !stashed(task) && (cleanupFailed.has(item.key) || (!running && !task.stopConfirmed) || partlyCleaned(task));
  const enter = enterAction(item);
  return [
    ...(enter ? [['enter', enter]] : []),
    ...(running ? [['s', 'send']] : []),
    ...(task && !task.stopConfirmed && !running ? [['u', 'resume']] : []),
    ...(running && !task.stashed ? [['z', 'stash']] : []),
    ...(cleanable ? [['D', 'clean up']] : []),
    ...(forceable ? [['F', 'force clean up']] : []),
    ...(task && !task.stopConfirmed ? [['d', running ? 'stop' : 'retire']] : []),
    ...(item.pr?.state === 'MERGED' && item.pr.cleanup === 'pending' ? [['a', 'clean up all merged']] : []),
    ...(item.pr ? [['o', 'PR']] : item.issue ? [['o', 'issue']] : []),
    ...(item.issue && item.pr ? [['l', 'Linear']] : []),
    ['h', 'hide'],
  ];
}

export function machineCells(machines = {}) {
  return Object.entries(machines).flatMap(([name, status]) => {
    const tone = !status.reachable ? 'red' : busy(status) ? 'yellow' : 'green';
    return [[`${name} `, 'dim'], [status.reachable ? '●' : '○', tone], [GAP]];
  });
}

function confirmLines(confirm) {
  if (confirm.kind === 'process-stop') {
    const row = confirm.process;
    return [
      [[`Stop ${row.name} (pid ${row.pid})?`, 'bold']],
      [[`${row.status === 'stale' ? 'Stale' : 'Owner unsure'}: ${row.reason}. ${size(row.rss)}.`, 'dim']],
      [['b1 checks it is still the same process, sends SIGTERM, and kills it only if it is still running 6s later.', 'dim']],
    ];
  }
  if (confirm.kind === 'remote-stop') {
    return [
      [[`Stop ${confirm.remote.name} on ${confirm.remote.host}?`, 'bold']],
      [[`The ${confirm.remote.host} coordinator owns it and stops it gracefully. Its logs, branch and checkout stay there.`, 'dim']],
    ];
  }
  if (confirm.kind === 'retire') {
    const { task } = confirm;
    const running = live(task) && task.state !== 'unknown';
    return [
      [[`${running ? 'Stop' : 'Retire'} ${task.name}?`, 'bold']],
      [[running ? `The agent is ${task.state}. It stops gracefully after its current step.` : `${cleanText(task.reason ?? 'Its process is unverified')}. Only a confirmed exit is retired.`, 'dim']],
      [['Logs, branch and checkout are kept. The tab closes and its agent slot is freed.', 'dim']],
    ];
  }
  if (confirm.kind === 'force') {
    return [
      [[`Force clean up ${confirm.label}?`, 'bold'], ['  best effort', 'yellow']],
      [['Retires the task and frees its slot. Stops only a process proven to be its agent; anything unverified keeps running and is listed.', 'dim']],
      [[confirm.checkout ? 'Removes the checkout only if nothing uses it. Uncommitted work keeps it unless you press p. Branch, commits and logs stay.' : 'Its session and logs stay.', 'dim']],
    ];
  }
  if (confirm.kind === 'cleanup') {
    const [first] = confirm.items;
    const label = first.task?.name ?? first.id;
    return [
      [[confirm.items.length > 1 ? `Clean up ${confirm.items.length} merged tasks?` : `Clean up ${label}?`, 'bold']],
      [[confirm.items.length > 1 ? 'Each one: stop its agent if running, archive its logs, remove its checkout.' : `Stops its agent if running, archives its logs, removes ${checkoutOf(first)}.`, 'dim']],
      [['Branches and commits stay. Uncommitted work blocks removal unless you press p.', 'dim']],
    ];
  }
  const choice = confirm.choices[confirm.index];
  const next = confirm.choices[(confirm.index + 1) % confirm.choices.length];
  return [
    [[`Launch ${confirm.label} in ${choice.name}`, 'bold'], [confirm.host ? ` on ${confirm.host}` : '', 'bold'], [confirm.index === 0 && confirm.sure ? '' : confirm.index === 0 ? '  best guess' : '  your pick', 'yellow']],
    ...(confirm.hosts?.length > 1 ? [[[`machine: ${confirm.host}${confirm.hostReason ? ` (${confirm.hostReason})` : ''}${GAP}m switches`, 'dim']]] : []),
    [[`why: ${choice.reasons.join('; ')}${confirm.choices.length > 1 && next !== choice ? `${GAP}next: ${next.name}` : ''}`, 'dim']],
    [[`${confirm.direct ? 'directly in the checkout, no worktree' : `${confirm.branch} from ${confirm.base ?? '…'}`}${GAP}${confirm.brief.split('\n')[0]}`, 'dim']],
  ];
}

function context(state) {
  if (state.hiddenView) return [['Hidden', 'bold'], [`${GAP}h unhides${GAP}H goes back`, 'dim']];
  if (state.machineView) return [['Machine', 'bold'], [`${GAP}M or esc goes back`, 'dim']];
  if (state.tab === TODAY_TAB) return [['Brief', state.mode === 'brief' ? 'bold' : 'dim'], [GAP], ['List', state.mode === 'list' ? 'bold' : 'dim']];
  if (state.tab === TASKS_TAB) {
    const filter = state.more?.[TASKS_TAB] && state.archiveFilter ? `${GAP}archive filtered by “${state.archiveFilter}”, f changes it` : '';
    return [[`agent slots ${state.capacity.used}/${state.capacity.max}${GAP}${slotSummary(state.slots)}`, state.slots?.dead ? 'yellow' : 'dim'], [filter, 'dim']];
  }
  return undefined;
}

const STYLES = { bold: { bold: true }, dim: { dim: true }, red: { fg: 1 }, green: { fg: 2 }, yellow: { fg: 3 }, blue: { fg: 4 }, magenta: { fg: 5 }, cyan: { fg: 6 } };
const styleOf = (names) => Object.assign({}, ...names.filter(Boolean).map((name) => STYLES[name]));
const NAVIGATION = ['up', 'down', 'pageup', 'pagedown', 'home', 'end'];

export function fit(value, width) {
  if (width <= 0) return '';
  const cut = truncate(cleanText(value), width, '…');
  return cut + ' '.repeat(Math.max(0, width - widthOf(cut)));
}

const cellsWidth = (cells) => cells.reduce((sum, [value]) => sum + widthOf(value), 0);

// Draws [text, ...styleNames] cells on one row; a highlighted row draws every cell in its style, keeping only bold.
function drawCells(frame, x, y, cells, width, over) {
  let used = 0;
  for (const [value, ...styles] of cells) {
    const room = width - used;
    if (room <= 0) break;
    const plain = String(value).replace(/\p{Cc}/gu, ' ');
    const part = widthOf(plain) > room ? fit(plain, room) : plain;
    if (part) text(frame, x + used, y, part, over ? { ...over, bold: styles.includes('bold') } : styleOf(styles));
    used += widthOf(part);
  }
}

const KEY_GAP = '   ';
const keysWidth = (pairs) => widthOf(pairs.map(([key, label]) => `${key} ${label}`).join(KEY_GAP));
const keyCells = (pairs) => pairs.flatMap(([key, label], index) => [[key, 'bold'], [` ${label}${index === pairs.length - 1 ? '' : KEY_GAP}`, 'dim']]);

// Every key on as few rows as fit, for dialogs, where no key may be dropped.
function keyRows(pairs, width) {
  const rows = [[]];
  for (const pair of pairs) {
    if (rows.at(-1).length && keysWidth([...rows.at(-1), pair]) > width) rows.push([]);
    rows.at(-1).push(pair);
  }
  return rows.map(keyCells);
}

function fitKeys(pairs, width) {
  const tail = pairs.filter(([key]) => key === '?' || key === 'q');
  const head = pairs.filter((pair) => !tail.includes(pair));
  const kept = head.filter((_pair, index) => keysWidth([...head.slice(0, index + 1), ...tail]) <= width);
  return keysWidth([...kept, ...tail]) <= width ? [...kept, ...tail] : kept;
}

function itemCells(item, width, spinner, now) {
  const inner = width - MARGIN.length;
  const right = [item.project, item.id].filter(Boolean).join('  ');
  const rightWidth = Math.min(widthOf(right), Math.floor(inner * 0.4));
  const title = fit(item.title, Math.max(8, inner - 6 - rightWidth));
  const dot = item.agent.dot ?? (item.agent.spin ? spinner ?? '●' : !item.agent.text || item.agent.tone === 'dim' ? '○' : '●');
  const head = [[MARGIN], [`${dot} `, item.agent.text ? item.agent.tone : 'dim'], [title, 'bold'],
    [' '.repeat(Math.max(2, inner - 4 - widthOf(title) - rightWidth))], [fit(right, rightWidth), 'dim']];
  return item.compact ? [head] : [head, [['    '], [meta(item, now).join(GAP), 'dim']]];
}

function rowCells(row, width, state, group) {
  if (row.kind === 'item') return itemCells(group === row.project ? { ...row, project: '' } : row, width, state.spinner, state.now);
  if (row.kind === 'section') return [[[MARGIN], [row.title.toUpperCase(), 'bold', 'dim'], [row.count === undefined ? '' : `  ${row.count}`, 'dim']], []];
  if (row.kind === 'note') return [[[MARGIN], [row.text, row.tone]]];
  return [[]];
}

function helpLines(width) {
  const keys = Math.max(...HELP.map(([key]) => widthOf(key))) + 2;
  const cell = ([key, label] = ['', ''], room) => [[fit(key, keys), 'bold'], [fit(label, Math.max(0, room - keys)), 'dim']];
  if (width < 90) return HELP.map((pair) => cell(pair, width));
  const half = Math.ceil(HELP.length / 2);
  const room = Math.floor((width - 2) / 2);
  return HELP.slice(0, half).map((pair, index) => [...cell(pair, room), ['  '], ...cell(HELP[half + index], room)]);
}

// Wraps a dialog line that is one styled run; lines made of several runs are cut instead.
const wrapCells = (cells, width) => (cells.length === 1
  ? wrap(cleanText(cells[0][0]), width).map((part) => [[part, ...cells[0].slice(1)]])
  : [cells]);

const NAMED = { up: 'up', down: 'down', left: 'left', right: 'right', enter: 'enter', tab: 'tab', escape: 'escape', pageup: 'page-up', pagedown: 'page-down', backspace: 'backspace' };

const textRows = (value, columns) => value.split('\n').reduce((sum, line) => sum + Math.max(1, wrap(line, Math.max(1, columns)).length), 0);

function keyName(key) {
  if (matchesShortcut(key, 'ctrl+c')) return 'ctrl-c';
  if (matchesShortcut(key, 'shift+tab')) return 'shift-tab';
  if (key.ctrl || key.alt) return undefined;
  if (key.name === 'char') return key.text;
  return NAMED[key.name];
}

export class LinearApp {
  constructor({ origin = process.env.REX_COORDINATOR_CWD ?? join(homedir(), 'rex-coord') } = {}) {
    this.origin = origin;
    this.state = { tab: TODAY_TAB, mode: 'brief', more: {}, selected: {}, rows: [], cursor: -1, cleanupFailed: new Set() };
    this.linear = { status: 'loading', message: 'Loading Linear issues…', open: [], done: [] };
    this.pending = new Map();
    this.bases = new Map();
    this.programStatus = new Map();
    this.goals = new Map();
    try { this.hosts = loadHosts(); } catch { this.hosts = { order: [], hosts: {} }; }
    this.self = selfName(this.hosts);
    this.machines = {};
    this.remote = {};
    this.dirty = true;
    this.data = this.snapshot();
    this.hidden = new Set(readPreferences().hidden);
    if (this.inboxCount()) this.state.tab = 0;
  }

  inboxCount() {
    return withoutHidden(buildView(0, this.view()), this.hidden).filter((row) => row.kind === 'item').length;
  }

  toggleHidden(item) {
    const hiding = !this.hidden.has(item.key);
    if (hiding) this.hidden.add(item.key); else this.hidden.delete(item.key);
    writePreferences({ ...readPreferences(), hidden: [...this.hidden] });
    this.status('dim', hiding ? `Hid ${item.id}. Press H to see hidden rows.` : `${item.id} is visible again.`);
  }

  view() {
    return { ...this.data, machine: this.machine, coordinator: this.coordinatorState(), tasks: this.data.tasks.map((task) => applyProgramStatus(task, this.programStatus.get(task.id))), linear: this.linear, remote: this.remote };
  }

  async pollMachines() {
    if (this.machinePolling || !this.hosts.order.length) return;
    this.machinePolling = true;
    try {
      const machines = await statuses(this.hosts);
      const others = this.hosts.order.filter((name) => name !== this.self);
      const remote = Object.fromEntries(await Promise.all(others.map(async (name) => {
        if (!machines[name]?.reachable) return [name, { error: machines[name]?.error ?? 'not reachable' }];
        try { return [name, { tasks: await tasksOf(this.hosts, name) }]; } catch (error) { return [name, { error: cleanText(error.stderr || error.message) }]; }
      })));
      const changed = JSON.stringify([machines, remote]) !== JSON.stringify([this.machines, this.remote]);
      this.machines = machines;
      this.remote = remote;
      if (changed) this.draw();
    } finally {
      this.machinePolling = false;
    }
  }

  async pollMachine() {
    if (this.machineReading) return;
    this.machineReading = true;
    try {
      this.machine = await readMachineAsync();
    } catch (error) {
      this.machine = { error: cleanText(error.stderr || error.message), at: Date.now() };
    } finally {
      this.machineReading = false;
    }
    this.draw();
  }

  hostChoice() {
    const up = this.hosts.order.filter((name) => this.machines[name]?.reachable);
    if (!up.length) return { host: this.self, hosts: [], reason: '' };
    const host = chooseHost({ order: this.hosts.order, statuses: this.machines });
    return { host, hosts: up, reason: busy(this.machines[this.self] ?? {}) && host !== this.self ? `${this.self} is busy` : 'least loaded first choice' };
  }

  remoteStop(item) {
    this.state.confirm = { kind: 'remote-stop', remote: item.remote };
    this.draw();
  }

  remoteSend(item) {
    const { host, id, name } = item.remote;
    this.ask(`Message ${name} on ${host}`, (message) => {
      if (!message) return this.status('dim', 'Nothing sent.');
      this.status('dim', `Sending to ${name} on ${host}…`);
      call(this.hosts, host, 'send', { id, message }).then((result) => this.status(result.ok ? 'green' : 'red', `${host}: ${explain(result)}`), (error) => this.status('red', `${host}: ${cleanText(error.stderr || error.message).slice(0, 160)}`));
    }, '', { multiline: true });
  }

  remoteLaunch(confirm, choice, params) {
    let repo;
    try { repo = githubRepository(execFileSync('git', ['-C', choice.path, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 5_000 }).trim()); } catch {}
    if (!repo) return this.status('red', `${choice.name} has no GitHub remote, so ${confirm.host} cannot find its checkout. Launch it here instead.`);
    const { host } = confirm;
    this.status('dim', `Asking the ${host} coordinator to launch ${params.name} in ${repo}…`);
    call(this.hosts, host, 'launch', { name: params.name, repo, task: params.task, branch: params.worktree?.branch, base: params.worktree?.base })
      .then((result) => { this.status(result.ok ? 'green' : 'red', `${host}: ${explain(result).slice(0, 200)}`); void this.pollMachines(); },
        (error) => this.status('red', `${host}: ${cleanText(error.stderr || error.message).slice(0, 200)}`));
  }

  coordinatorState() {
    const records = this.programStatus.get('coordinator') ?? [];
    const own = records.find((record) => record.id === 'rex-task');
    const root = records.find((record) => !record.id);
    const dialog = own?.state === 'blocked' ? (root?.state === 'blocked' && root.msg ? root.msg : own.msg ?? 'Waiting for you') : undefined;
    return { ask: own?.state === 'working' ? undefined : this.coordinatorAsk, dialog };
  }

  answerCoordinator() {
    this.ask('Answer the coordinator', (message) => (message ? this.request('message', { message }, 'Sent your answer to the coordinator.') : this.status('dim', 'Nothing sent.')), '', { multiline: true });
  }

  focusSurface(surface, label) {
    if (!surface) return this.status('yellow', `Could not find ${label}'s tab.`);
    const window = new RexSurfaceProvider().windowOf(surface);
    if (!window) return this.status('yellow', `${label}'s tab is closed.`);
    callRex(['do', 'session.select', '--args', JSON.stringify({ session_id: surfaceTarget(surface).session, window_id: window })]);
    this.status('green', `Opened ${label}; answer it there.`);
  }

  async pollStatus() {
    if (this.polling) return;
    this.polling = true;
    try {
      const watched = this.data.tasks.filter((task) => !task.stopConfirmed && task.state !== 'stopped');
      if (!this.coordinatorSurface || Date.now() - (this.coordinatorFound ?? 0) > 60_000) {
        this.coordinatorSurface = findCoordinatorSurface(this.origin) ?? this.coordinatorSurface;
        this.coordinatorFound = Date.now();
      }
      const [coordinator, ...results] = await Promise.all([readProgramStatus(this.coordinatorSurface), ...watched.map((task) => readProgramStatus(task.surface))]);
      const next = new Map(watched.flatMap((task, index) => (results[index] ? [[task.id, results[index]]] : [])));
      if (coordinator) next.set('coordinator', coordinator);
      const ask = readCoordinatorAsk(this.origin);
      const changed = JSON.stringify([...next]) !== JSON.stringify([...this.programStatus]) || JSON.stringify(ask) !== JSON.stringify(this.coordinatorAsk);
      this.coordinatorAsk = ask;
      this.programStatus = next;
      if (changed) this.draw();
    } finally {
      this.polling = false;
    }
  }

  refreshRegistry() {
    if (registryStamp() === this.registryStamp) return;
    this.data = this.snapshot();
    this.nameTabs();
    this.draw();
  }

  snapshot() {
    this.registryStamp = registryStamp();
    try {
      return {
        tasks: new TaskStore().list().filter((task) => task.originCwd === this.origin).map((task) => ({ ...task, goal: this.goalOf(task.sessionFile) })),
        prs: new PullRequestStore().list(this.origin),
        records: new RexWorktrees(null).records(),
        archive: readArchive(),
        work: this.readQueue(),
      };
    } catch (error) {
      this.state.status = { tone: 'red', text: `Task registry unreadable: ${cleanText(error.message)}` };
      return { tasks: [], prs: [], records: [], archive: [], work: this.readQueue() };
    }
  }

  readQueue() {
    try {
      this.workStamp = existsSync(workFile()) ? statSync(workFile()).mtimeMs : 0;
      return readWork();
    } catch (error) {
      return { error: `Work queue unreadable: ${cleanText(error.message)}`, entries: [] };
    }
  }

  refreshWork() {
    const stamp = existsSync(workFile()) ? statSync(workFile()).mtimeMs : 0;
    if (stamp === this.workStamp) return;
    this.data.work = this.readQueue();
    this.draw();
  }

  writeWork(change, done) {
    try {
      const { doc, result } = updateWork(change);
      this.data.work = doc;
      this.workStamp = statSync(workFile()).mtimeMs;
      this.status('green', done(result));
    } catch (error) {
      this.status('red', cleanText(error.message));
    }
  }

  queueFix() {
    this.ask('queue a fix, one sentence', (title) => (title
      ? this.writeWork((doc) => addWork(doc, { title }), (entry) => `Queued ${entry.id}. Nothing was started; enter on it drafts a start message.`)
      : this.status('dim', 'Nothing queued.')), '', { verb: 'queue' });
  }

  newBatch() {
    this.ask('new batch, what will it deliver?', (title) => (title
      ? this.writeWork((doc) => addWork(doc, { kind: 'batch', title }), (entry) => `Created batch ${entry.id}. m on a fix adds it; ask the coordinator to set its package and downstream repo.`)
      : this.status('dim', 'No batch created.')), '', { verb: 'create' });
  }

  moveToBatch(item) {
    const { entry } = item.work;
    const current = batchOf(this.data.work, entry.id);
    const open = this.data.work.entries.filter((row) => row.kind === 'batch' && row.state === 'open');
    const label = current ? `batch for ${entry.id}, empty takes it out of ${current.id}` : `batch for ${entry.id}, such as ${open[0]?.id ?? 'w3'}`;
    this.ask(label, (target) => {
      if ((target || undefined) === current?.id) return this.status('dim', 'Nothing changed.');
      this.writeWork((doc) => {
        if (current) changeWork(doc, current.id, { removeMembers: [entry.id] });
        if (target) changeWork(doc, target, { members: [entry.id] });
      }, () => (target ? `Moved ${entry.id} into ${target}.` : `Took ${entry.id} out of ${current.id}.`));
    }, current?.id ?? (open.length === 1 ? open[0].id : ''), { verb: 'move' });
  }

  workKey(item, name) {
    const { entry, step, done } = item.work;
    if (name === 'h') return this.toggleHidden(item);
    if (step && (name === 'enter' || name === ' ')) {
      return this.writeWork((doc) => changeWork(doc, entry.id, { [done ? 'uncheck' : 'check']: [step] }), () => `${done ? 'Unchecked' : 'Checked'} ${entry.id} step ${step}.`);
    }
    if (step) return undefined;
    if (name === 'enter' && entry.state !== 'dropped') return this.ask('Message the coordinator', (message) => (message ? this.request('message', { message }, 'Sending to the coordinator…') : this.status('dim', 'Nothing sent.')), workDraft(item), { multiline: true });
    if (name === ' ') {
      if (entry.state === 'dropped') return this.status('yellow', `${entry.id} is dropped. Press u to reopen it first.`);
      const state = entry.state === 'done' ? 'open' : 'done';
      return this.writeWork((doc) => changeWork(doc, entry.id, { state }), () => (state === 'done' ? `Marked ${entry.id} done.` : `Reopened ${entry.id}.`));
    }
    if (name === 'm' && entry.kind === 'fix') return this.moveToBatch(item);
    if (name === 'K' && entry.flag) return this.writeWork((doc) => changeWork(doc, entry.id, { dismissFlag: true }), () => `Dismissed the flag on ${entry.id}; that PR will not be flagged again.`);
    if (name === 'd' && entry.state !== 'dropped') return this.writeWork((doc) => changeWork(doc, entry.id, { state: 'dropped' }), () => `Dropped ${entry.id}. u reopens it.`);
    if (name === 'u' && entry.state === 'dropped') return this.writeWork((doc) => changeWork(doc, entry.id, { state: 'open' }), () => `Reopened ${entry.id}.`);
    if (name === 'o') return this.open(workLink(item, [...this.linear.open, ...this.linear.done]), entry.id);
    return undefined;
  }

  goalOf(file) {
    if (!file) return undefined;
    if (!this.goals.has(file)) {
      const goal = archiveGoal(file);
      if (!goal) return undefined;
      this.goals.set(file, goal);
    }
    return this.goals.get(file);
  }

  async refreshLinear() {
    this.linear = await loadLinear({ token: this.linear.token });
    this.nameTabs();
    this.draw();
  }

  nameTabs() {
    const preferences = readPreferences();
    const named = preferences.tabNames ?? {};
    const pending = tabsToName(this.data.tasks, [...this.linear.open, ...this.linear.done], named);
    if (!pending.length) return;
    const provider = new RexSurfaceProvider();
    for (const { task, label } of pending) {
      try {
        const window = provider.windowOf(task.surface);
        if (window) callRex(['window', 'rename', '-s', surfaceTarget(task.surface).session, window, label]);
        named[task.id] = window ? label : false;
      } catch {}
    }
    writePreferences({ ...readPreferences(), tabNames: named });
  }

  layout() {
    const data = this.view();
    const { state } = this;
    state.rows = state.hiddenView
      ? hiddenView(data, this.hidden, { search: state.search })
      : withoutHidden(state.machineView ? machineView(data.machine) : buildView(state.tab, data, { mode: state.tab === TODAY_TAB ? state.mode : 'brief', showStopped: Boolean(state.more[state.tab]), search: state.search, filter: state.archiveFilter }), this.hidden);
    const found = state.rows.findIndex((row) => row.kind === 'item' && row.key === state.selected[this.slot()]);
    state.cursor = found === -1 ? moveCursor(state.rows, -1, 0) : found;
    this.remember();
    state.inboxCount = this.inboxCount();
    state.counts = [state.inboxCount];
    state.working = data.tasks.filter((task) => live(task) && task.state === 'working').length;
    state.capacity = capacityOf(this.data.tasks, this.origin, [], readMaxAgents());
    state.slots = slotsOf(data.tasks, this.hidden);
    state.records = this.data.records;
    state.machines = this.machines;
    state.now = Date.now();
  }

  slot() { return this.state.hiddenView ? 'hidden' : this.state.machineView ? 'machine' : this.state.tab; }

  noteCleanup(entry, result) {
    if (!entry.key || result.outcome === 'duplicate') return;
    if (result.ok) this.state.cleanupFailed.delete(entry.key); else this.state.cleanupFailed.add(entry.key);
  }

  remember() {
    const row = this.state.rows[this.state.cursor];
    if (row?.kind === 'item') this.state.selected[this.slot()] = row.key;
  }

  draw() {
    this.dirty = true;
    this.repaint();
  }

  repaint() {
    this.app?.redraw();
  }

  status(tone, text) {
    clearTimeout(this.fade);
    this.state.status = text ? { tone, text } : undefined;
    if (text && ['dim', 'green'].includes(tone)) {
      this.fade = setTimeout(() => {
        if (this.pending.size || this.state.status?.text !== text) return;
        this.state.status = undefined;
        this.draw();
      }, STATUS_FADE);
    }
    this.draw();
  }

  start() {
    this.app = runApp({ view: (frame) => this.drawScreen(frame), keys: (key) => this.keys(key), surfaces: false, onSignal: () => this.unwatch() });
    this.watch();
  }

  watch() {
    this.poll = setInterval(() => { this.refreshRegistry(); this.checkRequests(); }, 500);
    this.statusTimer = setInterval(() => { this.refreshWork(); void this.pollStatus(); }, 3_000);
    this.frame = 0;
    this.spinTimer = setInterval(() => {
      if (!this.state.working) return;
      this.frame = (this.frame + 1) % SPINNER.length;
      this.state.spinner = SPINNER[this.frame];
      this.repaint();
    }, 80);
    void this.pollStatus();
    this.machineTimer = setInterval(() => { void this.pollMachines(); }, 20_000);
    void this.pollMachines();
    this.ownMachineTimer = setInterval(() => { if (this.state.machineView || Date.now() - (this.machine?.at ?? 0) > 60_000) void this.pollMachine(); }, 5_000);
    void this.pollMachine();
    this.reload = setInterval(() => { void this.refreshLinear(); }, 5 * 60_000);
    const missed = orphanResults();
    if (missed.length) this.state.status = { tone: missed.every((result) => result.ok) ? 'green' : 'yellow', text: `While the command center was closed: ${summarizeMissed(missed)}` };
    this.draw();
    void this.refreshLinear();
  }

  stop() {
    this.unwatch();
    this.app?.stop();
  }

  unwatch() {
    clearInterval(this.poll);
    clearInterval(this.statusTimer);
    clearInterval(this.spinTimer);
    clearInterval(this.machineTimer);
    clearInterval(this.ownMachineTimer);
    clearInterval(this.reload);
    clearTimeout(this.fade);
  }

  key(name) {
    try {
      if (this.state.confirm) return this.confirmKey(name);
      this.listKey(name);
    } catch (error) {
      this.status('red', cleanText(error.message));
    }
  }

  ask(label, submit, value = '', { multiline = false, verb } = {}) {
    this.promptCount = (this.promptCount ?? 0) + 1;
    this.state.prompt = { id: `prompt-${this.promptCount}`, label, kind: multiline ? 'editor' : 'input', value, submit, verb };
    this.state.status = undefined;
    this.draw();
  }

  closePrompt(message) {
    this.state.prompt = undefined;
    if (message) this.status('dim', message); else this.draw();
  }

  keys(key) {
    if (key.event === 'release') return true;
    const name = keyName(key);
    if (this.state.prompt) {
      if (name === 'escape' || name === 'ctrl-c') this.closePrompt('Cancelled.');
      return name !== undefined;
    }
    if (name === undefined) return false;
    // A confirmation must be a key pressed on its own, never one inside a burst of typed-ahead input.
    if (this.state.confirm && !key.alone && (name === 'enter' || name === 'p')) return true;
    this.key(name);
    return true;
  }

  // Keys reach an open dialog before its parts: a prompt or list inside it takes its own keys.
  dialogKeys(key, list) {
    if (this.state.prompt) {
      if (!['escape', 'ctrl-c'].includes(keyName(key))) return false;
      this.closePrompt('Cancelled.');
      return true;
    }
    if (list && NAVIGATION.includes(key.name)) return false;
    return this.keys(key);
  }

  drawScreen(frame) {
    if (this.dirty) { this.layout(); this.dirty = false; }
    const { state } = this;
    const { columns: width, rows: height } = frame.rect;
    const dialog = Boolean(state.help || state.confirm);
    const footerPrompt = state.prompt && !state.confirm ? state.prompt : undefined;
    let y = this.drawHeader(frame, 1);
    const about = context(state);
    if (about) { drawCells(frame, 0, y, [[MARGIN], ...about], width); y += 2; }
    const keysY = height - 2;
    let footer = keysY - 2;
    if (footerPrompt) footer = this.drawPrompt(frame, footerPrompt, { x: 0, y: 0, columns: width, rows: keysY - 1 }, true);
    else if (state.status?.text) drawCells(frame, 0, footer, [[MARGIN], [state.status.text, state.status.tone]], width);
    const confirm = this.confirmLayout(frame);
    const bottom = confirm ? Math.min(footer, confirm.box.y) : footer;
    this.drawList(frame, { x: 0, y, columns: width, rows: Math.max(1, bottom - y - 1) });
    if (!dialog) drawCells(frame, 0, keysY, [[MARGIN], ...keyCells(fitKeys(legend(state), width - MARGIN.length))], width);
    this.drawHelp(frame);
    this.drawConfirm(frame, confirm);
  }

  drawHeader(frame, y) {
    const { state } = this;
    const names = [...TABS, ...(state.search ? ['Search'] : [])];
    const items = names.map((label, index) => ({ value: String(index), label }));
    const value = state.hiddenView || state.machineView ? 'none' : String(state.tab);
    let x = MARGIN.length;
    Tabs.Root(frame, { id: 'tabs', label: 'Tabs', items, value, focusable: false }, (root) => Tabs.List(root, { x, y, columns: frame.rect.columns - x, rows: 1 }, (list) => {
      for (const [index, item] of items.entries()) {
        const count = index === 0 && state.counts?.[0] ? ` ${state.counts[0]}` : '';
        const rect = { x, y, columns: widthOf(item.label) + widthOf(count), rows: 1 };
        Tabs.Item(list, rect, (tab) => {
          const after = text(frame, rect.x, y, tab.label, tab.style);
          if (count) text(frame, after, y, count, STYLES.yellow);
        }, item);
        x += rect.columns + 4;
      }
    }));
    x -= 4;
    const status = [...machineCells(state.machines), [state.working ? `${state.spinner ?? '●'} ` : '', 'yellow'], [state.working ? `${state.working} working${GAP}` : '', 'dim'], [`${state.capacity.used}/${state.capacity.max} agents`, 'dim']];
    const room = frame.rect.columns - x - MARGIN.length - 1;
    if (cellsWidth(status) <= room) drawCells(frame, frame.rect.columns - MARGIN.length - cellsWidth(status), y, status, cellsWidth(status));
    return y + 2;
  }

  drawList(frame, rect) {
    const { state } = this;
    const items = state.rows.filter((row) => row.kind === 'item').map((row) => ({ value: row.key, label: cleanText(row.title) }));
    let group;
    const blocks = state.rows.map((row) => {
      if (row.kind === 'section') group = row.title;
      return rowCells(row, rect.columns, state, group);
    });
    const total = blocks.reduce((sum, block) => sum + block.length, 0);
    const starts = blocks.map((_block, index) => blocks.slice(0, index).reduce((sum, block) => sum + block.length, 0));
    let offset = Math.min(this.listOffset ?? 0, Math.max(0, total - rect.rows));
    if (blocks[state.cursor]) {
      const lead = state.rows[state.cursor - 1]?.kind === 'section' ? blocks[state.cursor - 1].length : 0;
      offset = scrollIntoView(offset, starts[state.cursor] + blocks[state.cursor].length - 1, rect.rows, total);
      offset = scrollIntoView(offset, starts[state.cursor] - lead, rect.rows, total);
    }
    this.listOffset = offset;
    // The launch dialog and the key list are not about the selected row, so it stops looking selected behind them.
    const highlight = state.help || state.confirm?.choices ? undefined : frame.theme.highlight;
    Listbox.Root(frame, {
      id: 'rows', label: 'Rows', items, value: '', highlighted: state.rows[state.cursor]?.key ?? '', loop: false, typeahead: false, spaceSelects: false,
      onHighlight: (key) => {
        state.cursor = state.rows.findIndex((row) => row.kind === 'item' && row.key === key);
        this.remember();
      },
      onValueChange: () => this.key('enter'),
    }, (root) => Listbox.Content(root, rect, (content) => {
      blocks.forEach((lines, index) => {
        const top = rect.y + starts[index] - offset;
        if (top + lines.length <= rect.y || top >= rect.y + rect.rows) return;
        const row = state.rows[index];
        const draw = (over) => lines.forEach((cells, line) => {
          if (top + line >= rect.y && top + line < rect.y + rect.rows) drawCells(frame, rect.x, top + line, cells, rect.columns, over);
        });
        if (row.kind !== 'item') return draw();
        Listbox.Item(content, { x: rect.x, y: Math.max(rect.y, top), columns: rect.columns, rows: Math.min(lines.length, rect.y + rect.rows - top) }, (item) => {
          const current = highlight && item.api.current() === item.value;
          if (current) paint(frame, item.rect, highlight);
          draw(current ? highlight : undefined);
        }, { value: row.key, label: cleanText(row.title) });
      });
    }));
  }

  // Draws a prompt at the bottom of rect (or its top when atBottom is false) and returns the row above it.
  drawPrompt(frame, prompt, rect, atBottom, limit = Math.max(1, Math.floor(frame.rect.rows * 0.3))) {
    const props = {
      id: prompt.id, label: prompt.label, autoFocus: true, value: prompt.value,
      onValueChange: (value) => { prompt.value = value; },
      onSubmit: (value) => { this.closePrompt(); prompt.submit(String(value).trim()); },
    };
    const inner = Math.max(1, rect.columns - 2 * MARGIN.length);
    let above = rect.y;
    if (prompt.kind === 'editor') {
      Textarea.Root(frame, props, (root) => {
        const rows = Math.min(Math.max(1, root.api.rows(inner - 2)), limit);
        const top = atBottom ? rect.y + rect.rows - rows - 3 : rect.y;
        text(frame, rect.x + MARGIN.length, top, truncate(prompt.label, inner), { fg: 4, bold: true });
        const rule = '─'.repeat(inner);
        text(frame, rect.x + MARGIN.length, top + 1, rule, STYLES.dim);
        Textarea.Field(root, { x: rect.x + MARGIN.length + 1, y: top + 2, columns: inner - 2, rows });
        prompt.focused ||= frame.focus(prompt.id);
        text(frame, rect.x + MARGIN.length, top + 2 + rows, rule, STYLES.dim);
        above = atBottom ? top - 1 : top + rows + 3;
      });
      return above;
    }
    Input.Root(frame, props, (root) => {
      const y = atBottom ? rect.y + rect.rows - 1 : rect.y;
      const x = text(frame, rect.x + MARGIN.length, y, `${prompt.label} › `);
      Input.Field(root, { x, y, columns: Math.max(1, rect.x + rect.columns - MARGIN.length - x), rows: 1 });
      prompt.focused ||= frame.focus(prompt.id);
      above = atBottom ? y - 1 : y + 1;
    });
    return above;
  }

  drawHelp(frame) {
    const width = Math.min(frame.rect.columns - 4, 140);
    const lines = helpLines(width - 4);
    const rows = Math.min(lines.length, frame.rect.rows - 8);
    const box = center(frame.rect, width, rows + 4);
    Dialog.Root(frame, { id: 'help', title: 'Keys', open: Boolean(this.state.help), dismissible: false,
      keys: (key) => {
        if (NAVIGATION.includes(key.name) || key.text === ' ') return false;
        if (key.event === 'release') return true;
        this.state.help = false;
        this.draw();
        return true;
      },
    }, (root) => Dialog.Content(root, box, (content) => {
      const inside = { x: content.rect.x + 1, y: content.rect.y, columns: content.rect.columns - 2, rows: content.rect.rows - 2 };
      ScrollArea.Root(frame, { id: 'help-lines', total: lines.length, scrollbar: lines.length > rows, autoFocus: true }, (area) => ScrollArea.Viewport(area, { ...inside, rows }, (view) => {
        const start = view.api.offset();
        for (let row = 0; row < rows && start + row < lines.length; row++) drawCells(frame, inside.x, inside.y + row, lines[start + row], inside.columns - 1);
      }));
      drawCells(frame, inside.x, inside.y + rows + 1, keyCells([...(lines.length > rows ? [['↑ ↓', 'scroll']] : []), ['any other key', 'closes']]), inside.columns);
    }));
  }

  // Size and place the confirmation before the list, so the list can stop above it and keep its target in view.
  confirmLayout(frame) {
    const { confirm, prompt } = this.state;
    if (!confirm) return undefined;
    const width = Math.min(frame.rect.columns - 4, 80);
    const inner = width - 4;
    const launch = Boolean(confirm.choices);
    const home = (cells) => cells.map(([value, ...styles]) => [String(value).replaceAll(homedir(), '~'), ...styles]);
    const [first = [], ...rest] = launch ? [] : confirmLines(confirm).map(home);
    const title = launch ? `Launch ${confirm.label}${confirm.host ? ` on ${confirm.host}` : ''}` : cleanText(first[0]?.[0] ?? '');
    // While a prompt is open inside the launch dialog, it is the only thing in it, so it fits small terminals.
    const body = prompt ? [] : (launch ? this.launchLines(confirm) : [...(first.length > 1 ? [first.slice(1).map(([value, ...styles]) => [value.trim(), ...styles])] : []), ...rest])
      .flatMap((cells) => wrapCells(cells, inner));
    const listRows = launch && !prompt ? Math.min(confirm.choices.length, 6) : 0;
    const keys = keyRows(legend(this.state).map((pair) => (launch && pair[0] === 'tab' ? ['↑ ↓  tab', 'pick a repository'] : pair)), inner);
    const content = (listRows ? listRows + 1 : 0) + body.length + keys.length + 1;
    // Padding goes first when the terminal is short, so no line of the confirmation is lost.
    const pad = content + 4 <= frame.rect.rows - 2 ? 1 : 0;
    const fixed = content + 2 + 2 * pad;
    const editorRows = prompt?.kind === 'editor' ? Math.max(1, Math.min(textRows(prompt.value, inner - 2), 8, frame.rect.rows - 2 - fixed - 3)) : 0;
    const promptRows = prompt ? (editorRows ? editorRows + 3 : 1) : 0;
    const height = Math.min(frame.rect.rows - 2, fixed + promptRows);
    const box = align(frame.rect, { width, height: height + 1, horizontal: 'center', vertical: 'end' });
    return { launch, inner, title, body, listRows, promptRows, editorRows, keys, pad, box: { ...box, rows: height } };
  }

  drawConfirm(frame, layout) {
    const { confirm } = this.state;
    const { launch, inner, title, body, listRows, promptRows, editorRows, keys, pad, box } = layout ?? { box: { x: 0, y: 0, columns: 1, rows: 1 }, body: [], keys: [] };
    Dialog.Root(frame, { id: `confirm-${confirm?.kind ?? 'none'}`, title: title ?? '', open: Boolean(confirm), dismissible: false,
      keys: (key) => this.dialogKeys(key, launch) }, (root) => Dialog.Content(root, box, (content) => {
      const x = content.rect.x + 1;
      let y = content.rect.y + pad;
      if (listRows) y = this.drawChoices(frame, { x, y, columns: inner, rows: listRows }) + 1;
      for (const cells of body) drawCells(frame, x, y++, cells, inner);
      if (this.state.prompt) y = this.drawPrompt(frame, this.state.prompt, { x: x - MARGIN.length, y, columns: inner + 2 * MARGIN.length, rows: promptRows }, false, editorRows);
      keys.forEach((cells, row) => drawCells(frame, x, content.rect.y + content.rect.rows - pad - keys.length + row, cells, inner));
    }));
  }

  launchLines(confirm) {
    const choice = confirm.choices[confirm.index];
    return [
      ...(confirm.hosts?.length > 1 ? [[[`machine: ${confirm.host}${confirm.hostReason ? ` (${confirm.hostReason})` : ''}${GAP}m switches`, 'dim']]] : []),
      [[confirm.direct ? `${choice.name}: directly in the checkout, no worktree` : `${confirm.branch} from ${confirm.base ?? '…'}`, 'dim']],
      [[`brief: ${confirm.brief.split('\n')[0]}`, 'dim']],
    ];
  }

  drawChoices(frame, rect) {
    const confirm = this.state.confirm;
    const items = confirm.choices.map((choice) => ({ value: choice.path, label: choice.name }));
    const name = Math.min(24, Math.max(...items.map((item) => widthOf(item.label))) + 2);
    Listbox.Root(frame, {
      id: `choices-${confirm.label}`, label: 'Repository', items, value: '', highlighted: confirm.choices[confirm.index].path, loop: false, typeahead: false, spaceSelects: false, autoFocus: true,
      onHighlight: (path) => {
        confirm.index = confirm.choices.findIndex((choice) => choice.path === path);
        void this.prepare();
      },
    }, (root) => Listbox.Content(root, rect, (content) => {
      const start = Math.max(0, Math.min(confirm.index - rect.rows + 1, confirm.choices.length - rect.rows));
      confirm.choices.slice(start, start + rect.rows).forEach((choice, row) => {
        const at = { ...rect, y: rect.y + row, rows: 1 };
        Listbox.Item(content, at, (item) => {
          const current = item.api.current() === item.value;
          if (current) paint(frame, at, frame.theme.highlight);
          const index = start + row;
          const pick = index !== confirm.index || (index === 0 && confirm.sure) ? '' : index === 0 ? 'best guess' : 'your pick';
          drawCells(frame, at.x, at.y, [[` ${fit(choice.name, name - 1)}`, 'bold'], [`${choice.reasons.join('; ')}${pick ? '   ' : ''}`, 'dim'], [pick, 'yellow']], at.columns, current ? frame.theme.highlight : undefined);
        }, items[start + row]);
      });
    }));
    return rect.y + rect.rows;
  }

  confirmKey(name) {
    const confirm = this.state.confirm;
    if (name === 'escape' || name === 'ctrl-c' || name === 'q') { this.state.confirm = undefined; return this.status('dim', 'Cancelled.'); }
    if (confirm.kind === 'cleanup') {
      if (name !== 'enter' && name !== 'p') return;
      this.state.confirm = undefined;
      const preserve = name === 'p';
      if (confirm.items.length > 1 || this.batch) this.batch = this.batch ? { ...this.batch, total: this.batch.total + confirm.items.length } : { total: confirm.items.length, done: 0, failed: [] };
      for (const item of confirm.items) {
        this.request('cleanup', { id: item.task?.logicalId ?? item.task?.id ?? item.pr?.taskId, checkout: checkoutOf(item), preserve },
          this.batch ? `Cleaning up: ${this.batch.done} of ${this.batch.total} done…` : `Cleaning up ${item.task?.name ?? item.id}…`, { batch: Boolean(this.batch), label: item.task?.name ?? item.id, checkout: checkoutOf(item), key: item.key });
      }
      return;
    }
    if (confirm.kind === 'force') {
      if (name !== 'enter' && !(name === 'p' && confirm.checkout)) return;
      this.state.confirm = undefined;
      return this.request('force-cleanup', { id: confirm.id, checkout: confirm.checkout, preserve: name === 'p' },
        `Force cleaning up ${confirm.label}…`, { label: confirm.label, checkout: confirm.checkout, key: confirm.key });
    }
    if (confirm.kind === 'process-stop') {
      if (name !== 'enter') return;
      this.state.confirm = undefined;
      const { pid, start, name: label } = confirm.process;
      this.status('dim', `Stopping ${label} (${pid})…`);
      return void stopProcess({ pid, start }).then((result) => { this.status('green', result.text); void this.pollMachine(); },
        (error) => this.status('red', cleanText(error.message).slice(0, 200)));
    }
    if (confirm.kind === 'remote-stop') {
      if (name !== 'enter') return;
      this.state.confirm = undefined;
      const { host, id, name: label } = confirm.remote;
      this.status('dim', `Asking the ${host} coordinator to stop ${label}…`);
      return void call(this.hosts, host, 'stop', { id }).then((result) => { this.status(result.ok ? 'green' : 'red', `${host}: ${explain(result)}`); void this.pollMachines(); },
        (error) => this.status('red', `${host}: ${cleanText(error.stderr || error.message).slice(0, 160)}`));
    }
    if (confirm.kind === 'retire') {
      if (name !== 'enter') return;
      this.state.confirm = undefined;
      return this.request('stop', { id: confirm.task.logicalId ?? confirm.task.id }, `Asked the coordinator to stop ${confirm.task.name}…`);
    }
    if (name === 'tab' && confirm.choices.length > 1) { confirm.index = (confirm.index + 1) % confirm.choices.length; return this.prepare(); }
    if (name === 'm' && confirm.hosts?.length > 1) {
      confirm.host = confirm.hosts[(confirm.hosts.indexOf(confirm.host) + 1) % confirm.hosts.length];
      confirm.hostReason = 'your pick';
      return this.draw();
    }
    if (name === 'N') return this.ask('new project name, created under ~/dev', (project) => this.newProject(confirm, project), confirm.subject.name ?? slugFor(confirm.subject.title ?? confirm.label), { verb: 'create' });
    if (name === 't') return this.ask('repository path', (path) => this.typedRepository(confirm, path), join(homedir(), 'dev', ''));
    if (name === 'e') return this.ask(`Brief for ${confirm.label}`, (text) => { if (text) confirm.brief = text; this.draw(); }, confirm.brief, { multiline: true, verb: 'save' });
    if (name !== 'enter') return;
    if (!confirm.base) return this.status('yellow', 'Still fetching the base branch…');
    if (!confirm.brief.trim()) { this.state.confirm = undefined; return this.status('dim', 'Empty brief; nothing launched.'); }
    const choice = confirm.choices[confirm.index];
    this.state.confirm = undefined;
    if (confirm.subject.team?.key) saveRepository(confirm.subject.team.key, choice.path);
    const params = launchParams(confirm.subject, { repo: choice.path, base: confirm.base, brief: confirm.brief });
    if (confirm.host && confirm.host !== this.self) return this.remoteLaunch(confirm, choice, params);
    this.request('launch', params, `Asked the coordinator to launch ${params.name} in ${choice.name}${confirm.warning ? `. ${confirm.warning}` : ''}…`);
  }

  listKey(name) {
    const { state } = this;
    const count = TABS.length + (state.search ? 1 : 0);
    if (name === '?') { state.help = true; return this.draw(); }
    if (name === 'escape' && (state.hiddenView || state.machineView)) { state.hiddenView = false; state.machineView = false; return this.draw(); }
    if (name === 'escape') return this.status('dim', 'Press q to quit.');
    if (name === 'q' || name === 'ctrl-c') { this.stop(); process.exit(0); }
    if (['up', 'down', 'k', 'j', 'page-up', 'page-down'].includes(name)) {
      state.cursor = moveCursor(state.rows, state.cursor, { up: -1, k: -1, down: 1, j: 1, 'page-up': -10, 'page-down': 10 }[name]);
      this.remember();
      return this.draw();
    }
    if ((/^[1-9]$/.test(name) && Number(name) <= count) || name === 'tab' || name === 'shift-tab') {
      state.tab = /^[1-9]$/.test(name) ? Number(name) - 1 : (state.tab + (name === 'tab' ? 1 : count - 1)) % count;
      state.hiddenView = false;
      state.machineView = false;
      state.status = undefined;
      return this.draw();
    }
    if ((name === 'left' || name === 'right') && state.tab === TODAY_TAB) { state.mode = state.mode === 'brief' ? 'list' : 'brief'; return this.draw(); }
    if (name === 'x' && !state.hiddenView && !state.machineView) { state.more[state.tab] = !state.more[state.tab]; return this.draw(); }
    if (name === 'H') { state.hiddenView = !state.hiddenView; state.machineView = false; state.status = undefined; return this.draw(); }
    if (name === 'M') {
      state.machineView = !state.machineView;
      state.hiddenView = false;
      state.status = undefined;
      if (state.machineView) void this.pollMachine();
      return this.draw();
    }
    if (name === 'r') {
      this.data = this.snapshot();
      this.status('dim', 'Refreshing…');
      return void this.refreshLinear().then(() => this.status(this.linear.status === 'ok' ? 'dim' : 'yellow', this.linear.status === 'ok' ? `Refreshed ${new Date().toLocaleTimeString()}.` : this.linear.message.split('\n')[0]));
    }
    const item = state.rows[state.cursor]?.kind === 'item' ? state.rows[state.cursor] : undefined;
    if (name === 'n') return this.ask('new task, what should it do?', (goal) => this.newTask(goal));
    if (name === 'w') return this.queueFix();
    if (name === 'b' && state.tab === TASKS_TAB) return this.newBatch();
    if (name === 'f' && state.tab === TASKS_TAB) {
      return this.ask('filter the archive', (text) => { state.archiveFilter = text; state.more[TASKS_TAB] = true; state.selected[state.tab] = undefined; this.draw(); }, state.archiveFilter ?? '', { verb: 'filter' });
    }
    if (name === '/') return this.ask('search Linear or paste an issue link', (text) => this.search(text));
    if (name === 'c') {
      const cleanup = item?.pr?.state === 'MERGED' && item.pr.cleanup === 'pending' ? `Clean up ${item.task?.name ?? 'the task'} now that ${item.pr.url} is merged.` : '';
      return this.ask('Message the coordinator', (message) => (message ? this.request('message', { message }, 'Sending to the coordinator…') : this.status('dim', 'Nothing sent.')), cleanup, { multiline: true });
    }
    if (!item) return;
    if (item.work) return this.workKey(item, name);
    if (item.process) {
      if (name === 'enter') return this.status('dim', `${item.process.pid}: ${item.process.command}`);
      if (name === 'd' && ['stale', 'unsure'].includes(item.process.status)) { this.state.confirm = { kind: 'process-stop', process: item.process }; return this.draw(); }
      if (name === 'h') return this.toggleHidden(item);
      return undefined;
    }
    if (item.coordinator && name === 'enter') return item.coordinator.dialog ? this.focusSurface(this.coordinatorSurface, 'the coordinator') : this.answerCoordinator();
    if (item.coordinator && name === 'y' && item.coordinator.ask) return this.request('message', { message: 'Yes.' }, 'Answered the coordinator: yes.');
    if (item.approval && name === 'enter') return this.cleanup([item]);
    if (item.approval && name === 'F') return this.force(item);
    if (item.approval && name === 'K') return this.request('retain', { url: item.pr.url }, `Keeping ${item.task?.name ?? item.id}…`);
    if (item.archive && name === 'enter') return this.recall(item);
    if (item.archive && name === 'v') return this.viewTranscript(item);
    if (item.archive && name === 'o') return this.open(item.archive.pullRequests?.[0], item.id);
    if (item.remote) {
      if (name === 's' && item.remote.state !== 'stopped') return this.remoteSend(item);
      if (name === 'd' && item.remote.state !== 'stopped') return this.remoteStop(item);
      if (name === 'h') return this.toggleHidden(item);
      if (name === 'enter') return this.status('dim', `${item.remote.name} runs on ${item.remote.host}. Switch Rex to ${item.remote.host} to open its tab.`);
      return undefined;
    }
    if (name === 'enter') return this.enter(item);
    if (name === 'o') return this.open(item.pr?.url ?? item.issue?.url, item.id);
    if (name === 'l') return item.issue ? this.open(item.issue.url, item.id) : this.status('yellow', `${item.id} has no linked Linear issue.`);
    if (name === 's') return this.send(item);
    if (name === 'd') return this.retire(item);
    if (name === 'h') return this.toggleHidden(item);
    if (name === 'D') return this.cleanup([item]);
    if (name === 'F') return this.force(item);
    if (name === 'a') {
      if (!(item.pr?.state === 'MERGED' && item.pr.cleanup === 'pending')) return this.status('yellow', 'Select a merged PR in the Inbox to clean up all merged tasks.');
      return this.cleanup(inbox(this.view()).merged.filter((entry) => !this.hidden.has(entry.key) && checkoutOf(entry)));
    }
    if (name === 'u') return this.resume(item);
    if (name === 'z') return this.stash(item);
  }

  enter(item) {
    if (stashed(item.task)) return this.resume(item);
    if (live(item.task)) return this.focus(item.task);
    if (item.pr) return this.open(item.pr.url, item.id);
    if (item.issue && !['completed', 'canceled'].includes(item.issue.state.type)) return this.startLaunch(item.issue);
    if (item.issue) return this.open(item.issue.url, item.id);
    this.status('yellow', `${item.id} is stopped. Press u to resume it.`);
  }

  recall(item) {
    const { archive } = item;
    const file = archive.taskLog?.archived;
    if (!file || !existsSync(file)) return this.status('red', `The archived conversation for ${item.id} is missing.`);
    const repo = String(archive.repository ?? '');
    const cwd = repo && existsSync(repo) ? repo : homedir();
    const binding = join(homedir(), '.rex', 'repositories', `${createHash('sha256').update(repo).digest('hex')}.json`);
    const saved = existsSync(binding) ? JSON.parse(readFileSync(binding, 'utf8')).session : undefined;
    const session = JSON.parse(callRex(['ls', '--json'])).sessions.find((entry) => entry.session_id === saved)?.session_id;
    const label = `recall ${item.id}`;
    const command = [join(homedir(), '.pi/agent/bin/pi'), '--fork', file];
    const created = session
      ? JSON.parse(callRex(['window', 'new', '-s', session, label, '-c', cwd, '--json', '--shell=none', '--', ...command]))
      : JSON.parse(callRex(['new', basename(repo) || 'recall', '-c', cwd, '--window', label, '--json', '--shell=none', '--', ...command]));
    const target = session ?? created.session_id;
    const window = created.window_id ?? created.initial_windows?.[0]?.window_id;
    callRex(['do', 'session.select', '--args', JSON.stringify({ session_id: target, window_id: window })]);
    this.status('green', `Reopened ${item.id}'s conversation as a new Pi session in ${basename(cwd)}. The archive is unchanged.`);
  }

  viewTranscript(item) {
    const file = item.archive.taskLog?.archived;
    if (!file || !existsSync(file)) return this.status('red', `The archived conversation for ${item.id} is missing.`);
    const out = join(homedir(), '.rex', 'history-views', `${item.archive.id}.html`);
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    this.status('dim', `Exporting ${item.id}'s transcript…`);
    execFile(join(homedir(), '.pi/agent/bin/pi'), ['--export', file, out], { timeout: 60_000 }, (error) => {
      if (error) return this.status('red', `Could not export the transcript: ${cleanText(error.message).slice(0, 120)}`);
      execFile('open', [out], () => {});
      this.status('green', `Opened ${item.id}'s transcript in your browser.`);
    });
  }

  focus(task) {
    const window = new RexSurfaceProvider().windowOf(task.surface);
    if (!window) return this.status('yellow', `${task.name}'s tab is closed. Press u to resume it in a new tab.`);
    callRex(['do', 'session.select', '--args', JSON.stringify({ session_id: surfaceTarget(task.surface).session, window_id: window })]);
    this.status('green', task.state === 'blocked' ? `Opened ${task.name}; answer it there.` : `Focused ${task.name}.`);
  }

  open(url, label) {
    if (!/^https:\/\/\S+$/.test(url ?? '')) return this.status('yellow', `${label} has no link to open.`);
    const [command, args, where] = opener(url, { config: this.hosts, self: this.self });
    execFile(command, args, { timeout: 15_000 }, (error) => { if (error) this.status('red', `Could not open ${url}${where ? ` on ${where}` : ''}`); });
    this.status('green', `Opened ${url}${where ? ` on ${where}` : ''}`);
  }

  send(item) {
    if (!live(item.task)) return this.status('yellow', item.task ? `${item.task.name} is stopped; nothing to send to.` : `${item.id} has no running agent. Press enter to launch one.`);
    const { task } = item;
    this.ask(`Message ${task.name}`, (message) => (message
      ? this.request('send', { id: task.logicalId ?? task.id, message }, `Sending to ${task.name}…`)
      : this.status('dim', 'Nothing sent.')), '', { multiline: true });
  }

  resume(item) {
    if (!item.task) return this.status('yellow', `${item.id} has no agent to resume.`);
    if (item.task.stashed && !item.task.stopConfirmed) return this.status('yellow', `${item.task.name} is still being stashed. Resume it once its agent has exited.`);
    if (item.task.stopConfirmed && !item.task.stashed) return this.status('yellow', `${item.task.name} was retired and its tab closed. Launch a new task instead.`);
    if (live(item.task) && item.task.state !== 'unknown') return this.status('yellow', `${item.task.name} is ${item.task.state}. Use s to send it a message.`);
    this.request('resume', { id: item.task.logicalId ?? item.task.id }, `Asked the coordinator to resume ${item.task.name}…`);
  }

  cleaning() {
    return new Set([...this.pending.values()].flatMap((entry) => (entry.checkout ? [entry.checkout] : [])));
  }

  cleanup(items) {
    const busy = this.cleaning();
    const seen = new Set();
    const usable = items.filter((item) => {
      const checkout = checkoutOf(item);
      if (!checkout || !(item.task?.id ?? item.pr?.taskId) || busy.has(checkout) || seen.has(checkout)) return false;
      seen.add(checkout);
      return true;
    });
    if (!usable.length && items.some((item) => busy.has(checkoutOf(item)))) return this.status('yellow', this.batch ? `Already cleaning up: ${this.batch.done} of ${this.batch.total} done.` : 'Already cleaning that up.');
    if (!usable.length) return this.status('yellow', `${items[0]?.id ?? 'This row'} has no checkout to clean up.`);
    this.state.confirm = { kind: 'cleanup', items: usable };
    this.state.status = undefined;
    this.draw();
  }

  force(item) {
    const id = item.task?.logicalId ?? item.task?.id ?? item.pr?.taskId;
    if (!id) return this.status('yellow', `${item.id} has no task to clean up.`);
    const checkout = checkoutOf(item);
    if (checkout && this.cleaning().has(checkout)) return this.status('yellow', 'Already cleaning that up.');
    this.state.confirm = { kind: 'force', id, checkout, key: item.key, label: item.task?.name ?? item.id };
    this.state.status = undefined;
    this.draw();
  }

  stash(item) {
    if (!item.task) return this.status('yellow', `${item.id} has no agent to stash.`);
    if (item.task.stashed) return this.status('dim', `${item.task.name} is already ${item.task.stopConfirmed ? 'stashed. Press u to resume it' : 'being stashed'}.`);
    if (!live(item.task) || ['unknown', 'error'].includes(item.task.state)) return this.status('yellow', `${item.task.name} is not running. Only a running or idle agent can be stashed.`);
    this.request('stash', { id: item.task.logicalId ?? item.task.id }, `Asked the coordinator to stash ${item.task.name}…`);
  }

  retire(item) {
    if (!item.task) return this.status('yellow', `${item.id} has no agent to retire.`);
    if (item.task.stopConfirmed) return this.status('dim', `${item.task.name} is already retired.`);
    this.state.confirm = { kind: 'retire', task: item.task };
    this.draw();
  }

  newTask(goal) {
    if (!goal) return this.status('dim', 'Nothing launched.');
    const name = slugFor(goal, this.data.tasks.filter(live).map((task) => task.name));
    this.startLaunch({ title: goal, name, branchName: `jal/${name}` });
  }

  async search(text) {
    if (!text) return this.status('dim', 'Nothing searched.');
    if (!this.linear.token) return this.status('yellow', this.linear.message?.split('\n')[0] ?? 'Linear is still loading.');
    this.state.search = { query: text, status: 'Searching Linear…' };
    this.state.tab = SEARCH_TAB;
    this.draw();
    try {
      const issues = await findIssues(this.linear.token, text);
      this.state.search = { query: issueReference(text) ?? text, issues };
      this.state.selected[SEARCH_TAB] = undefined;
      const [only] = issues;
      if (issueReference(text) && issues.length === 1 && !live(linkedTask(only, this.data.tasks)) && !['completed', 'canceled'].includes(only.state.type)) return this.startLaunch(only);
      this.status('dim', issues.length ? `${issues.length} result${issues.length === 1 ? '' : 's'}. Enter takes one on.` : '');
    } catch (error) {
      this.state.search = { query: text, status: cleanText(error.message), tone: 'red' };
      this.draw();
    }
  }

  startLaunch(subject) {
    this.launch(subject).catch((error) => { this.state.confirm = undefined; this.status('red', cleanText(error.message)); });
  }

  async launch(subject) {
    const capacity = capacityOf(this.data.tasks, this.origin, [], readMaxAgents());
    const label = subject.identifier ?? subject.name;
    if (capacity.used >= capacity.max) return this.status('red', `Agent cap reached (${capacity.used}/${capacity.max}). Retire a task with d before launching ${label}.`);
    this.status('dim', `Working out where ${label} belongs…`);
    const config = readLinearConfig();
    const choices = await rankRepositories(subject, {
      candidates: knownRepositories({ records: this.data.records, config }),
      tasks: this.data.tasks, records: this.data.records, issues: [...this.linear.open, ...this.linear.done], config,
    });
    const branch = launchParams(subject, { repo: '', base: '', brief: '' }).worktree.branch;
    const brief = subject.identifier ? issueBrief(subject, branch) : taskBrief({ goal: subject.title, branch });
    const machine = this.hostChoice();
    const confirm = { kind: 'launch', subject, label, branch, brief, choices, index: 0, sure: confident(choices), host: machine.host, hosts: machine.hosts, hostReason: machine.reason };
    if (!choices.length) return this.ask('repository path', (path) => this.typedRepository(confirm, path), join(homedir(), 'dev', ''));
    this.state.confirm = confirm;
    return this.prepare();
  }

  newProject(confirm, project) {
    const name = slugFor(project ?? '');
    if (!project) return this.status('dim', 'No project created.');
    let path;
    try { path = createProject(name); } catch (error) { return this.status('red', cleanText(error.message)); }
    confirm.choices.unshift({ path, name, reasons: ['new project you just created'] });
    confirm.index = 0;
    confirm.sure = true;
    this.state.confirm = confirm;
    return this.prepare();
  }

  typedRepository(confirm, path) {
    if (!path || !isAbsolute(path) || !existsSync(join(path, '.git'))) return this.status('red', `${path || 'That path'} is not a Git checkout.`);
    const existing = confirm.choices.findIndex((choice) => choice.path === path);
    if (existing === -1) confirm.choices.unshift({ path, name: basename(path), reasons: ['you typed it'] });
    confirm.index = existing === -1 ? 0 : existing;
    confirm.sure = true;
    this.state.confirm = confirm;
    return this.prepare();
  }

  async prepare() {
    const confirm = this.state.confirm;
    const choice = confirm.choices[confirm.index];
    confirm.base = undefined;
    confirm.warning = undefined;
    confirm.direct = directCheckout(choice.path);
    if (confirm.direct) {
      confirm.base = 'HEAD';
      return this.status('dim', '');
    }
    this.status('dim', `Fetching ${choice.name}'s default branch…`);
    if (!this.bases.has(choice.path)) this.bases.set(choice.path, defaultBase(choice.path));
    let result;
    try { result = await this.bases.get(choice.path); } catch (error) {
      this.bases.delete(choice.path);
      return this.status('red', `${choice.name} has no origin/HEAD (${cleanText(error.message).slice(0, 80)}). Press tab for another repository.`);
    }
    if (this.state.confirm !== confirm || confirm.choices[confirm.index] !== choice) return undefined;
    Object.assign(confirm, result);
    this.status('dim', '');
  }

  request(action, params, message, meta = {}) {
    const id = submitRequest({ origin: this.origin, action, params });
    this.pending.set(id, { at: Date.now(), warned: false, ...meta });
    this.status('dim', message);
  }

  checkRequests() {
    for (const [id, entry] of this.pending) {
      const result = requestState(id, requestRoot());
      if (result.state === 'done' && entry.batch && this.batch) {
        this.pending.delete(id);
        this.data = this.snapshot();
        this.batch.done += 1;
        this.noteCleanup(entry, result);
        if (result.outcome === 'duplicate') this.batch.skipped = (this.batch.skipped ?? 0) + 1;
        else if (!result.ok) this.batch.failed.push(`${entry.label} (${explain(result).slice(0, 80)})`);
        const { total, done, failed, skipped = 0 } = this.batch;
        if (done < total) this.status('dim', `Cleaning up: ${done} of ${total} done${failed.length ? `, ${failed.length} need attention` : ''}…`);
        else {
          this.batch = undefined;
          this.status(failed.length ? 'yellow' : 'green', batchSummary({ total, failed, skipped }));
        }
      } else if (result.state === 'done') {
        this.pending.delete(id);
        this.data = this.snapshot();
        this.noteCleanup(entry, result);
        this.status(result.ok ? (['queued', 'partial'].includes(result.outcome) ? 'yellow' : 'green') : 'red', explain(result));
      } else if (result.state === 'queued' && Date.now() - entry.at > REQUEST_TTL) {
        this.pending.delete(id);
        if (entry.batch && this.batch) this.batch = undefined;
        this.status('red', 'The coordinator never picked that up, so nothing was done. Run pinned or /reload it, then try again.');
      } else if (result.state === 'queued' && !entry.warned && Date.now() - entry.at > 10_000) {
        entry.warned = true;
        this.status('yellow', `The coordinator hasn't picked this up. Run pinned, or /reload it. The request expires ${REQUEST_TTL / 1000}s after sending.`);
      }
    }
  }
}

export const tabLabel = (issue) => fit(`${issue.identifier} ${issue.title}`, 40).trimEnd();

export function tabsToName(tasks, issues, named) {
  return tasks.filter((task) => live(task) && !(task.id in named)).flatMap((task) => {
    const issue = issues.find((entry) => linkedTask(entry, [task]));
    return issue ? [{ task, label: tabLabel(issue) }] : [];
  });
}

export function summarizeMissed(results) {
  const counts = new Map();
  for (const result of results) {
    const text = cleanText(result.text).split('. ')[0];
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return [...counts].map(([text, count]) => (count > 1 ? `${text} (×${count})` : text)).join('   ');
}

export function slotsOf(tasks, hidden = new Set()) {
  const held = tasks.filter((task) => task.persistent && !task.stopConfirmed);
  return {
    working: held.filter((task) => ['working', 'blocked', 'stopping'].includes(task.state)).length,
    idle: held.filter((task) => ['done', 'idle'].includes(task.state)).length,
    dead: held.filter((task) => ['unknown', 'error'].includes(task.state)).length,
    hidden: held.filter((task) => hidden.has(`t:${task.id}`)).length,
  };
}

export function slotSummary(slots = {}) {
  return [
    `${slots.working ?? 0} working`,
    `${slots.idle ?? 0} idle`,
    slots.dead ? `${slots.dead} not running, d retires` : '',
    slots.hidden ? `${slots.hidden} hidden, H shows` : '',
  ].filter(Boolean).join('   ');
}

export function batchSummary({ total, failed, skipped = 0 }) {
  const cleaned = total - failed.length - skipped;
  return [
    `Cleaned up ${cleaned} of ${total}.`,
    skipped ? `${skipped} already in progress elsewhere, not counted.` : '',
    failed.length ? `Not cleaned: ${failed.join('; ')}` : '',
  ].filter(Boolean).join(' ');
}

export function explain(result) {
  if (/^Unsupported request action/.test(result.text ?? '')) return 'The coordinator is running older code that cannot do this yet. Run /reload in its tab, then try again.';
  if (/ctx is stale/.test(result.text ?? '')) return 'The coordinator was reloading when this arrived; nothing was done. Try again.';
  return result.text || (result.ok ? 'Done.' : 'Failed.');
}

export function readProgramStatus(surface, run = execFile) {
  let target;
  try { target = surfaceTarget(surface); } catch { return Promise.resolve(undefined); }
  return new Promise((resolve) => {
    run(rexBinary(), ['--autostart=false', 'block', 'call', '-s', target.session, '-b', target.block, 'program_status'], { encoding: 'utf8', timeout: 5_000 }, (error, stdout) => {
      if (error) return resolve(undefined);
      try { resolve(JSON.parse(stdout).records ?? []); } catch { resolve(undefined); }
    });
  });
}

export function archiveGoal(file) {
  try {
    const bytes = Buffer.alloc(256 * 1024);
    const descriptor = openSync(file, 'r');
    let text;
    try { text = bytes.subarray(0, readSync(descriptor, bytes, 0, bytes.length, 0)).toString('utf8'); } finally { closeSync(descriptor); }
    for (const row of text.split('\n')) {
      let entry;
      try { entry = JSON.parse(row); } catch { continue; }
      if (entry.message?.role !== 'user') continue;
      const content = entry.message.content;
      const body = typeof content === 'string' ? content : (content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('\n');
      const goal = body.split('\n').map((line) => line.trim()).find((line) => line && !line.startsWith('<') && !line.startsWith('#') && !/^(complete your task|you are an? )\b/i.test(line));
      if (goal) return cleanText(goal.replace(/^(goal|task):\s*/i, '').replace(/^resolve\s+[A-Za-z][A-Za-z0-9]*-\d+:\s*/i, ''));
    }
  } catch {}
  return undefined;
}

export function findCoordinatorSurface(origin) {
  try {
    const sessions = JSON.parse(callRex(['ls', '--json'])).sessions;
    const ordered = [...sessions.filter((session) => ['Command', 'pinned'].includes(session.label)), ...sessions.filter((session) => !['Command', 'pinned'].includes(session.label))];
    for (const session of ordered) {
      const view = JSON.parse(callRex(['session', 'inspect', session.session_id, '--json']));
      for (const block of (view.windows ?? []).flatMap((window) => window.layers.flatMap((layer) => layer.blocks))) {
        if (block.creator_name !== 'com.superlogical.terminal') continue;
        const info = JSON.parse(callRex(['block', 'call', '-s', session.session_id, '-b', block.block_id, 'process']));
        if ([info.foreground, ...(info.ancestors ?? [])].some((process) => process?.argv0 === 'pi' && process.cwd === origin)) return `${session.session_id}/${block.block_id}`;
      }
    }
  } catch {}
  return undefined;
}

export function readCoordinatorAsk(origin, root = join(homedir(), '.pi', 'agent', 'sessions')) {
  try {
    const directory = join(root, `--${origin.slice(1).replaceAll('/', '-')}--`);
    const newest = readdirSync(directory).filter((name) => name.endsWith('.jsonl')).map((name) => join(directory, name))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
    if (!newest) return undefined;
    const size = statSync(newest).size;
    const length = Math.min(size, 256 * 1024);
    const bytes = Buffer.alloc(length);
    const descriptor = openSync(newest, 'r');
    try { readSync(descriptor, bytes, 0, length, size - length); } finally { closeSync(descriptor); }
    const entries = bytes.toString('utf8').split('\n').slice(size > length ? 1 : 0).flatMap((row) => { try { return [JSON.parse(row)]; } catch { return []; } });
    return coordinatorAsk(entries);
  } catch {
    return undefined;
  }
}

export const inApp = (url) => url.replace(/^https:\/\/linear\.app\//, 'linear://');

export function opener(link, { platform = process.platform, config = { order: [], hosts: {} }, self } = {}) {
  const url = inApp(link);
  if (platform === 'darwin') return ['open', [url]];
  const desk = Object.entries(config.hosts).find(([name]) => name !== self && name !== config.order?.[0])
    ?? Object.entries(config.hosts).find(([name]) => name !== self);
  if (!desk) return ['xdg-open', [link]];
  const [name, host] = desk;
  return ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host.ssh, `open '${url.replaceAll("'", "'\\''")}'`], name];
}

export function registryStamp(roots = [new TaskStore().root, new PullRequestStore().root, new RexWorktrees(null).registry, new TaskHistory().root]) {
  return roots.map((root) => (existsSync(root) ? statSync(root).mtimeMs : 0)).join(':');
}

export function readArchive(history = new TaskHistory()) {
  try {
    return history.list().map((row) => ({ ...row, goal: archiveGoal(row.taskLog?.archived) }));
  } catch {
    return [];
  }
}

const preferencesFile = () => process.env.REX_COMMAND_CENTER_PREFS ?? join(homedir(), '.rex', 'command-center.json');

export function readPreferences(file = preferencesFile()) {
  if (!existsSync(file)) return { hidden: [] };
  const value = JSON.parse(readFileSync(file, 'utf8'));
  return { ...value, hidden: Array.isArray(value.hidden) ? value.hidden.map(String) : [] };
}

export function writePreferences(value, file = preferencesFile()) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

const readMaxAgents = () => loadPersistentConfig(getSubagentsConfigDir(), getSubagentsConfigExamplePath()).maxAgents;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.stdout.isTTY) throw new Error('rex-linear needs an interactive terminal.');
  const app = new LinearApp();
  process.on('uncaughtException', (error) => { app.stop(); console.error(error); process.exit(1); });
  // The coordinator sends SIGUSR2 after a Rex change: load the new code in this same process and tab.
  process.on('SIGUSR2', () => {
    app.stop();
    process.execve(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], process.env);
  });
  app.start();
}
