import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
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

const idOf = (file) => basename(file, '.json');
const reportedFile = (name, root) => join(root, name, 'reported.json');
const reportedIds = (name, root) => {
  try { return new Set(JSON.parse(readFileSync(reportedFile(name, root), 'utf8'))); } catch { return new Set(); }
};
// Only IDs still waiting are kept, so a later outage of the same task is reported afresh.
function writeReported(name, ids, root) {
  const waiting = new Set((pendingFollowUps(root).find((entry) => entry.name === name)?.files ?? []).map(idOf));
  const kept = [...ids].filter((id) => waiting.has(id));
  const file = reportedFile(name, root);
  if (!kept.length) { if (existsSync(file)) unlinkSync(file); return; }
  writeFileSync(`${file}.tmp`, JSON.stringify(kept), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

// Holds a message for a task that cannot take it now. Returns true when nothing held for the task was reported yet,
// so the caller reports the hold once however many messages join it.
export function holdFollowUp(name, message, root = outboxRoot()) {
  const before = reportedIds(name, root);
  queueFollowUp(name, message, root);
  const files = pendingFollowUps(root).find((entry) => entry.name === name).files;
  writeReported(name, files.map(idOf), root);
  return !files.some((file) => before.has(idOf(file)));
}

export const combined = (messages) => (messages.length === 1 ? messages[0]
  : `Follow-ups that waited while you were busy, in the order they were sent:\n\n${messages.map((message, index) => `${index + 1}. ${message}`).join('\n\n')}`);

// Runs on the coordinator's timer without a model turn. ready() decides whether this coordinator should deliver to the task now;
// blocked() names why the task cannot take follow-ups at all. Messages that cannot be delivered stay queued for when it
// can, and report() hears about each message once, with its ID.
// held backs a task off after a busy answer, because every refused send leaves a line in its delivery ledger.
export async function flushFollowUps({ tasks, origin, ready, blocked = () => undefined, send, report, root = outboxRoot(), held = new Map(), now = Date.now() }) {
  for (const { name, files, messages } of pendingFollowUps(root)) {
    const task = liveTask(tasks, origin, name);
    if (!task || (held.get(name) ?? 0) > now) continue;
    const undelivered = (reason) => {
      held.set(name, now + 60_000);
      const seen = reportedIds(name, root);
      const fresh = files.map((file, index) => ({ id: idOf(file), message: messages[index] })).filter((entry) => !seen.has(entry.id));
      writeReported(name, files.map(idOf), root);
      if (fresh.length) report(task, reason, fresh);
    };
    const reason = blocked(task);
    if (reason) { undelivered(reason); continue; }
    if (!ready(task)) continue;
    const result = await send(task, combined(messages));
    if (!result.ok && BUSY.test(result.text)) { held.set(name, now + 30_000); continue; }
    if (!result.ok) { undelivered(result.text); continue; }
    held.delete(name);
    for (const file of files) unlinkSync(file);
    writeReported(name, reportedIds(name, root), root);
  }
}
