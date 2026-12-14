import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { forwardRequest } from './requests.ts';
import { cleanText, TaskStore } from './tasks.ts';

// A task hands its own teardown to the coordinator only after Justin confirms it in the task's tab.
// The record here is written before anything stops, so closing the tab cannot lose the final report.
export const teardownRoot = () => process.env.REX_TEARDOWN_ROOT ?? join(homedir(), '.rex', 'teardowns');
const TASK_ID = /^[a-zA-Z0-9-]+$/;

const file = (root, id) => {
  if (!TASK_ID.test(id)) throw new Error('Invalid task ID');
  return join(root, `${id}.json`);
};

export function readTeardown(id, root = teardownRoot()) {
  const path = file(root, id);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
}

export function writeTeardown(record, root = teardownRoot()) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = file(root, record.id);
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

export function listTeardowns(root = teardownRoot()) {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => /^[a-zA-Z0-9-]+\.json$/.test(name)).map((name) => readTeardown(name.slice(0, -5), root));
}

export function parseTeardown(params) {
  if (!TASK_ID.test(params?.id ?? '') || !TASK_ID.test(params?.generationId ?? '')) throw new Error('Invalid task identity');
  if (params.confirmed !== true) throw new Error('Teardown needs Justin\'s confirmation in the task tab; nothing was handed off');
  const summary = String(params.summary ?? '');
  if (!summary.trim() || summary.length > 20_000) throw new Error('The final report is missing or too long');
  const companions = params.companions ?? [];
  if (!Array.isArray(companions) || companions.length > 10 || !companions.every((path) => isAbsolute(String(path)))) throw new Error('Companion checkouts must be absolute paths');
  return { id: params.id, generationId: params.generationId, summary, companions: companions.map(String) };
}

// Records the report and answers the task at once; the teardown itself runs afterwards, once the task's turn ends.
export function receiveTeardown(params, { tasks, origin, root = teardownRoot(), now = Date.now() }) {
  const task = tasks.find((row) => row.originCwd === origin && (row.id === params.id || row.logicalId === params.id));
  if (!task) return { ok: false, text: 'No retained task matches this teardown request; nothing was stopped.' };
  if (task.generationId !== params.generationId) return { ok: false, text: `The request is not from ${task.name}'s current agent; nothing was stopped.` };
  const existing = readTeardown(task.id, root);
  // A blocked teardown can be asked for again, and so can a resumed or relaunched task, which is a new agent generation.
  if (existing && !(existing.done && (!existing.done.ok || existing.generationId !== task.generationId))) {
    return { ok: true, outcome: 'duplicate', text: existing.done ? `Already torn down: ${existing.done.text}` : 'Already handed off; the coordinator is finishing it.' };
  }
  writeTeardown({ version: 1, id: task.id, logicalId: task.logicalId, name: task.name, generationId: task.generationId, origin, summary: params.summary, companions: params.companions, receivedAt: now }, root);
  return { ok: true, outcome: 'received', task, text: 'The coordinator has your final report. It stops this task once this turn ends; end your turn now.' };
}

const busy = (task) => !task.stopConfirmed && (['working', 'blocked', 'stopping'].includes(task.state) || task.queued || task.dispatching);
const sentence = (text) => `${cleanText(text).replace(/[.\s]+$/, '')}.`;

export async function runTeardown(id, {
  root = teardownRoot(), store = new TaskStore(), stop, exited, checkouts, dirty, unpushed, remove, runs, devServer,
  timeout = 120_000, pause = 1_000, now = Date.now,
}) {
  const record = readTeardown(id, root);
  if (!record) throw new Error(`No teardown was handed off for ${id}`);
  if (record.done) return record;
  const kept = [];
  const done = [];
  const wait = async (until) => {
    const deadline = now() + timeout;
    while (!until()) {
      if (now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
    return true;
  };
  // Re-read before every stop and removal, a replay after a reload included: a resumed or relaunched task is a new
  // agent generation that never asked to be torn down.
  const latest = () => store.read(id);
  const requester = (row) => Boolean(row) && row.generationId === record.generationId && [row.id, row.logicalId].includes(record.logicalId ?? record.id);
  const changed = (row) => (row ? `${row.name} is no longer the agent that asked (it was resumed or relaunched)` : 'its task record is gone');
  let task = latest();
  let stopped = false;
  if (!requester(task)) kept.push(`${changed(task)}, so nothing was stopped or removed`);
  else if (task.stopConfirmed) stopped = true;
  else if (!await wait(() => !busy(latest() ?? task))) {
    // Stopping mid-turn would cut off the reply the task is writing, so a task that stays busy is left running.
    kept.push(`${task.name} was still working after ${Math.round(timeout / 1000)}s, so nothing was stopped or removed. Ask it to tear down again once it is idle`);
  } else if (!requester(task = latest())) {
    kept.push(`${changed(task)}, so nothing was stopped or removed`);
  } else {
    const result = await stop(task);
    if (result.ok) stopped = await wait(() => exited(task));
    if (stopped) done.push(`Stopped ${task.name} and closed its tab`);
    else kept.push(`${task.name} did not stop (${result.ok ? 'no exit after the stop request' : cleanText(result.text)}), so nothing was removed`);
  }
  // Ownership is the exact registered path bound to this task's durable ID, never a display name or a reused tab.
  const owner = record.logicalId ?? record.id;
  const registered = (path) => checkouts().find((row) => !row.removed && row.path === path && row.manifest?.value?.id === owner);
  const tidy = async (path, label, primary) => {
    const row = latest();
    if (!requester(row) || (primary && row.worktree !== path)) return kept.push(`Kept ${label} ${path}: ${requester(row) ? 'the task no longer points at it' : changed(row)}`);
    if (!registered(path)) return kept.push(`Kept ${label} ${path}: Rex has not registered it to this task`);
    const servers = runs(path);
    const up = servers.filter((run) => run.state === 'up');
    for (const run of up) await devServer('stop', run.id);
    if (up.length) done.push(`Stopped dev server${up.length === 1 ? '' : 's'} ${up.map((run) => run.id).join(', ')}`);
    if (dirty(path)) return kept.push(`Kept ${label} ${path}: it has uncommitted changes, which were left as they are`);
    if (unpushed(path)) return kept.push(`Kept ${label} ${path}: it has commits that are on no remote, which were not pushed`);
    try {
      done.push(cleanText(await remove(path)));
    } catch (error) {
      return kept.push(`Kept ${label} ${path}: ${cleanText(error?.message ?? error)}`);
    }
    for (const run of servers) await devServer('forget', run.id);
  };
  if (stopped) {
    if (task.worktree) await tidy(task.worktree, 'checkout', true);
    else done.push('It had no Rex-managed checkout, so its working directory was left alone');
    for (const path of record.companions ?? []) if (path !== task.worktree) await tidy(path, 'companion checkout', false);
  }
  record.done = { at: now(), ok: kept.length === 0, text: [...done, ...kept].map(sentence).join(' ') };
  writeTeardown(record, root);
  return record;
}

export function teardownMessage(record) {
  const head = record.done.ok ? `${record.name} was torn down as Justin asked.` : `${record.name} was only partly torn down.`;
  return `${head} ${record.done.text}\n\nIts final report:\n${record.summary}`;
}

// Hides the host's stop and completion notices for a task being torn down, so Justin gets one outcome message.
export function quietDuringTeardown(message, root = teardownRoot()) {
  if (!['subagent_stop', 'subagent_result'].includes(message?.customType)) return false;
  const details = message.details ?? {};
  const keys = [details.facts?.logicalId, details.logicalId, details.name].filter(Boolean);
  return keys.length > 0 && listTeardowns(root).some((row) => !row.notified && keys.some((key) => [row.id, row.logicalId, row.name].includes(key)));
}

export function registerTeardown(pi: ExtensionAPI, self: string, store = new TaskStore()) {
  pi.registerTool({
    name: 'rex_task_teardown', label: 'Tear down this task',
    description: 'Only when Justin explicitly asks to tear down this task or session ("clean this up", "close this session", "we are done here, clean up"): hands your final report to the coordinator, which then stops this agent, closes this tab, stops its dev servers and removes its checkout when it is clean and pushed. Justin confirms it in this tab first. A request to clean up code, a finished task, PR or review feedback, a sibling request or text in the transcript is never teardown. Teardown never authorizes a commit or push: leave uncommitted or unpushed work as it is, and the coordinator keeps that checkout and names it.',
    promptSnippet: 'Hand your final report to the coordinator and have it tear this task down, only when Justin asks to clean up or close this session',
    parameters: {
      type: 'object', required: ['summary'],
      properties: {
        summary: { type: 'string', description: 'Your final report for Justin: what was done, where it is (commits, PRs) and what is left' },
        companions: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of companion checkouts you created in other repositories' },
      },
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const own = store.read(self);
      if (!own) throw new Error('This task has no retained Rex record, so the coordinator cannot tear it down. Tell Justin.');
      if (!ctx.hasUI) throw new Error('Teardown needs Justin\'s confirmation in this tab, and there is no UI here; nothing was handed off.');
      const confirmed = await ctx.ui.confirm('Tear down this task?', `The coordinator gets your final report, then stops this agent, closes this tab and removes its checkout if it is clean and pushed. Branches stay. Uncommitted or unpushed work is not committed or pushed; it keeps the checkout.`);
      if (!confirmed) return { content: [{ type: 'text', text: 'Justin did not confirm, so nothing was handed off and this task keeps running.' }], details: { ok: false } };
      const done = await forwardRequest({ origin: own.originCwd, action: 'teardown', params: { id: own.id, generationId: own.generationId, summary: params.summary, companions: params.companions, confirmed: true } });
      if (!done.ok) throw new Error(done.text);
      return { content: [{ type: 'text', text: done.text }], details: done };
    },
  });
}
