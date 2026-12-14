import { cleanText } from './tasks.ts';
import { addWork, changeWork, findWork, goalOf, isClosed, blockers, readWork, updateWork, workFile } from './work.ts';

// The Rex session a task's tab belongs in when its fix is in an open goal: one per goal, across repositories.
export function goalSessionFor(name, file = workFile()) {
  let doc;
  try { doc = readWork(file); } catch { return undefined; }
  const fix = doc.entries.find((entry) => entry.kind === 'fix' && entry.state !== 'dropped' && entry.links.task === name && goalOf(doc, entry.id) && !isClosed(goalOf(doc, entry.id)));
  if (!fix) return undefined;
  const goal = goalOf(doc, fix.id);
  const words = cleanText(goal.title).toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return { key: `goal:${goal.id}`, label: words.slice(0, 3).join('-') || goal.id };
}

const PR = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d*)$/;
const NAME = /^[\w.-]{1,100}$/;

export const STANDING_PERMISSIONS = 'Standing permission for a goal Justin asked for or a PR he already authorized: open it as a draft, push fixes, merge its base branch in (never force push, rebase or rewrite history), fix bot and CI findings, reply to and resolve CodeRabbit and Factory review comments, and mark the PR ready for review once every check passes. Never merge: when it is approved, say it is ready. Repository rules that need his review before publishing, such as Mastra UI on localhost, still apply. Replying to human reviewers, merging, deploys, requesting reviewers and Linear comments still need Justin.';

// Every task agent gets this as a system prompt section, whatever its brief says.
export const TASK_RULES = [
  'You are a Rex task agent working for Justin. He may log off and lose context, so keep the work moving: what he asked for is not a question of whether you may do it.',
  STANDING_PERMISSIONS,
  'Decide bookkeeping with an obvious answer yourself and say what you did: a Linear ticket state that should match its PR (back to In Progress while its PR is unmerged), sequencing, merging the base branch in, rerunning flaky checks.',
  'Ask Justin with ask_user_question only for architecture or product decisions and the actions above that still need him. Every question must stand alone for someone who has not read this session: what it is and why it matters, in plain words, with no commit SHAs or internal IDs he would have to look up, and your recommendation as the first option marked (Recommended), so one word answers it. A question that fails this is logged as coordination friction.',
].join('\n');

const SHA = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i;

// What makes a question to Justin an interruption instead of a decision he can make in one word.
export function questionProblems(question) {
  const text = `${question?.question ?? ''} ${question?.context ?? ''}`;
  const problems = [];
  if (SHA.test(text)) problems.push('quotes a commit SHA');
  const options = Array.isArray(question?.options) ? question.options : [];
  if (!options.some((option) => /\(Recommended\)/i.test(String(option?.label ?? option))) && !/recommend/i.test(text)) problems.push('has no recommendation');
  return problems;
}

// Several records can share a name after a relaunch; the newest live one owns it.
export function liveTask(tasks, origin, name) {
  return tasks.filter((row) => row.originCwd === origin && !row.stopConfirmed && [row.name, row.logicalId, row.id].includes(name))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
}

const fixesOf = (doc, task) => doc.entries.filter((entry) => entry.kind === 'fix' && entry.state !== 'dropped' && entry.links.task === task);
const goalsOf = (doc, task) => new Set(fixesOf(doc, task).map((fix) => goalOf(doc, fix.id)?.id).filter(Boolean));

export function parseSibling(params) {
  const fail = (message) => { throw new Error(message); };
  if (!/^[a-zA-Z0-9-]+$/.test(params.from ?? '')) fail('Invalid sender task ID');
  if (params.kind === 'ask') {
    if (!NAME.test(params.to ?? '')) fail('Ask needs the sibling task name in to');
    const request = cleanText(params.request);
    if (!request || request.length > 4000) fail('Ask needs a request of 1 to 4000 characters');
    return { from: params.from, kind: 'ask', to: params.to, request };
  }
  if (params.kind === 'wait') {
    if (!PR.test(params.pr ?? '')) fail('Wait needs a canonical GitHub PR URL in pr');
    return { from: params.from, kind: 'wait', pr: params.pr };
  }
  return fail('Kind must be ask or wait');
}

// Runs in the coordinator, without a model turn: delivers mechanical requests between tasks of one goal.
export async function handleSibling(params, { tasks, origin, deliver, file = workFile(), poke = () => {} }) {
  const sender = tasks.find((row) => row.originCwd === origin && (row.id === params.from || row.logicalId === params.from));
  if (!sender) return { ok: false, text: 'This task is not one of the coordinator\'s retained tasks, so it has no goal.' };
  const doc = readWork(file);
  const mine = goalsOf(doc, sender.name);
  if (!mine.size) return { ok: false, friction: true, text: `${sender.name} is not in a goal, so it has no siblings. Ask the coordinator with caller_ping to add its fix to a goal.` };
  if (params.kind === 'ask') {
    const shared = [...goalsOf(doc, params.to)].map((id) => findWork(doc, id)).find((goal) => mine.has(goal.id));
    if (!shared) return { ok: false, friction: true, text: `${params.to} is not in a goal with ${sender.name}. Ask Justin in your session if it still needs to happen.` };
    const message = `Request from sibling task ${sender.name} (goal ${shared.id} ${shared.title}):\n${params.request}\n\nDo it if it is mechanical, under this standing rule. ${STANDING_PERMISSIONS} Reply or report back with rex_sibling ask to ${sender.name}. If it needs a judgment call, ask Justin in your session with ask_user_question.`;
    const outcome = await deliver(params.to, message);
    if (outcome === 'sent') return { ok: true, text: `Delivered to ${params.to}. Its answer arrives here as a sibling request, or Justin sees its question in its tab.` };
    if (outcome === 'busy') return { ok: false, text: `${params.to} is mid-turn with a follow-up already queued. Try again after its current turn, or continue with other work.` };
    return { ok: false, friction: true, text: `${params.to} is not running (stopped, stashed or crashed), so nothing was delivered. Ask Justin in your session whether to resume it.` };
  }
  const { result } = updateWork((current) => {
    const waiting = fixesOf(current, sender.name).filter((fix) => !isClosed(fix) && mine.has(goalOf(current, fix.id)?.id));
    if (!waiting.length) throw new Error(`${sender.name} has no open fix in its goal to hold the wait.`);
    const goal = goalOf(current, waiting[0].id);
    let target = current.entries.find((entry) => entry.kind === 'fix' && entry.state !== 'dropped' && entry.links.pr === params.pr);
    if (!target) {
      target = addWork(current, { title: `PR #${PR.exec(params.pr)[1]} lands`, pr: params.pr });
      // Lands before the first fix waiting on it, so the plan stays in landing order.
      goal.members.splice(goal.members.findIndex((member) => member.id === waiting[0].id), 0, { id: target.id });
    }
    for (const fix of waiting) if (fix.id !== target.id) changeWork(current, fix.id, { dependsOn: [target.id] });
    return { target, waiting: waiting.map((fix) => fix.id) };
  }, file);
  poke();
  const landed = result.target.state === 'done';
  return { ok: true, text: `${result.waiting.join(', ')} now ${landed ? 'depended on' : 'wait on'} ${result.target.id} (${params.pr})${landed ? ', which already landed; you are resumed on the next heartbeat' : '. You are resumed automatically when it lands; stop here or continue with other work'}.` };
}

// Only a full queue or a slow hand-off is worth retrying; anything else, such as an unattached agent, needs a person.
export const sendOutcome = (error) => (/rejected-busy|still working on it|picked the request up/.test(error) ? 'busy' : 'gone');

const signature = (entry) => [...entry.dependsOn].sort().join(' ');

// Open fixes whose dependencies all landed since their task was last told, grouped by task.
export function dueWakes(doc) {
  const byTask = new Map();
  for (const entry of doc.entries) {
    if (entry.kind !== 'fix' || isClosed(entry) || !entry.links.task || !entry.dependsOn.length) continue;
    if (entry.woke === signature(entry) || blockers(doc, entry).length) continue;
    const landed = entry.dependsOn.map((id) => findWork(doc, id)).map((dep) => `${dep.id} ${dep.title}${dep.links.pr ? ` (${dep.links.pr})` : ''}`);
    const row = byTask.get(entry.links.task) ?? { task: entry.links.task, marks: {}, lines: [] };
    row.marks[entry.id] = signature(entry);
    row.lines.push(`${entry.id} ${entry.title}: ${landed.join('; ')} landed.`);
    byTask.set(entry.links.task, row);
  }
  return [...byTask.values()].map(({ task, marks, lines }) => ({
    task, marks,
    text: `What you were waiting on has landed:\n${lines.join('\n')}\nContinue that work now. ${STANDING_PERMISSIONS}`,
  }));
}

// Records the dependency set that was announced, so a dependency added meanwhile still wakes the task later.
export function markWoken(doc, marks) {
  for (const [id, woke] of Object.entries(marks)) {
    const entry = doc.entries.find((row) => row.id === id);
    if (entry) entry.woke = woke;
  }
}
