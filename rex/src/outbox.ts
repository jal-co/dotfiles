import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { liveTask } from './goals.ts';

export const outboxRoot = () => process.env.REX_OUTBOX_ROOT ?? join(homedir(), '.rex', 'outbox');
// What the host and the recovered-task path say when an agent's one follow-up slot is taken.
export const BUSY = /rejected-busy|already has queued follow-up/;
const NAME = /^[\w.-]{1,100}$/;
const FILE = /^\d{13}-[a-f0-9-]{36}\.json$/;

let last = 0;

// Keyed by task name, so a follow-up still reaches the task after a resume gives it a new record.
export function queueFollowUp(name, message, root = outboxRoot()) {
  if (!NAME.test(name)) throw new Error(`Cannot queue a follow-up for task ${name}`);
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // File names sort in send order, so two sends in the same millisecond still keep theirs.
  last = Math.max(Date.now(), last + 1);
  const file = join(dir, `${last}-${randomUUID()}.json`);
  writeFileSync(`${file}.tmp`, JSON.stringify({ message }), { mode: 0o600, flag: 'wx' });
  renameSync(`${file}.tmp`, file);
  return readdirSync(dir).filter((entry) => FILE.test(entry)).length;
}

export function pendingFollowUps(root = outboxRoot()) {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => NAME.test(name)).flatMap((name) => {
    const files = readdirSync(join(root, name)).filter((entry) => FILE.test(entry)).sort().map((entry) => join(root, name, entry));
    return files.length ? [{ name, files, messages: files.map((file) => JSON.parse(readFileSync(file, 'utf8')).message) }] : [];
  });
}

export const combined = (messages) => (messages.length === 1 ? messages[0]
  : `Follow-ups that waited while you were busy, in the order they were sent:\n\n${messages.map((message, index) => `${index + 1}. ${message}`).join('\n\n')}`);

// Runs on the coordinator's timer without a model turn. ready() decides whether this coordinator should deliver to the task now.
// held backs a task off after a busy answer, because every refused send leaves a line in its delivery ledger.
export async function flushFollowUps({ tasks, origin, ready, send, report, root = outboxRoot(), held = new Map(), now = Date.now() }) {
  for (const { name, files, messages } of pendingFollowUps(root)) {
    const task = liveTask(tasks, origin, name);
    if (!task || !ready(task) || (held.get(name) ?? 0) > now) continue;
    const result = await send(task, combined(messages));
    if (!result.ok && BUSY.test(result.text)) { held.set(name, now + 30_000); continue; }
    held.delete(name);
    for (const file of files) unlinkSync(file);
    if (!result.ok) report(name, result.text, messages);
  }
}
