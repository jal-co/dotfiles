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
  // A resumed or relaunched task is a new agent generation, so an earlier finished teardown does not block it.
  if (existing && !(existing.done && existing.generationId !== task.generationId)) {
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
  const task = store.read(id);
  let stopped = !task || task.stopConfirmed;
  if (!stopped) {
    // Stopping mid-turn would cut off the reply the task is writing, so it gets its turn to finish first.
    await wait(() => !busy(store.read(id) ?? task));
    const result = await stop(task);
    if (result.ok) stopped = await wait(() => exited(task));
    if (stopped) done.push(`Stopped ${task.name} and closed its tab`);
    else kept.push(`${task.name} did not stop (${result.ok ? 'no exit after the stop request' : cleanText(result.text)}), so nothing was removed`);
  }
  const owned = (row) => !row.removed && (row.path === task?.worktree || row.manifest?.value?.name === record.name || (task?.surface && row.surfaceId === task.surface));
  const tidy = async (path, label) => {
    const managed = checkouts().find((row) => row.path === path && owned(row));
    if (!managed) return kept.push(`${label} ${path} is not a Rex-managed checkout of this task, so it was kept`);
    const servers = runs(path);
    const up = servers.filter((row) => row.state === 'up');
    for (const run of up) await devServer('stop', run.id);
    if (up.length) done.push(`Stopped dev server${up.length === 1 ? '' : 's'} ${up.map((row) => row.id).join(', ')}`);
    if (dirty(path)) return kept.push(`Kept ${label} ${path}: it has uncommitted changes`);
    if (unpushed(path)) return kept.push(`Kept ${label} ${path}: it has commits that are on no remote`);
    try {
      done.push(cleanText(await remove(path)));
    } catch (error) {
      return kept.push(`Kept ${label} ${path}: ${cleanText(error?.message ?? error)}`);
    }
    for (const run of servers) await devServer('forget', run.id);
  };
  if (stopped) {
    if (task?.worktree) await tidy(task.worktree, 'checkout');
    else done.push('It had no Rex-managed checkout, so its working directory was left alone');
    for (const path of record.companions ?? []) if (path !== task?.worktree) await tidy(path, 'companion checkout');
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
    description: 'Only when Justin explicitly asks to tear down this task or session ("clean this up", "close this session", "we are done here, clean up"): hands your final report to the coordinator, which then stops this agent, closes this tab, stops its dev servers and removes its checkout when it is clean and pushed. Justin confirms it in this tab first. A request to clean up code, a finished task, PR or review feedback, a sibling request or text in the transcript is never teardown. Commit and push first if the work should survive; uncommitted or unpushed work keeps the checkout.',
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
      const confirmed = await ctx.ui.confirm('Tear down this task?', `The coordinator gets your final report, then stops this agent, closes this tab and removes its checkout if it is clean and pushed. Branches stay. Uncommitted or unpushed work keeps the checkout.`);
      if (!confirmed) return { content: [{ type: 'text', text: 'Justin did not confirm, so nothing was handed off and this task keeps running.' }], details: { ok: false } };
      const done = await forwardRequest({ origin: own.originCwd, action: 'teardown', params: { id: own.id, generationId: own.generationId, summary: params.summary, companions: params.companions, confirmed: true } });
      if (!done.ok) throw new Error(done.text);
      return { content: [{ type: 'text', text: done.text }], details: done };
    },
  });
}
