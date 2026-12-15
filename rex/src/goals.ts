import { cleanText } from './tasks.ts';
import { addWork, changeWork, describeWork, findWork, goalOf, isClosed, blockers, prLine, readWork, updateWork, workFile, workStatus } from './work.ts';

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

export const STANDING_PERMISSIONS = 'Standing permission for a goal Justin asked for or a PR he already authorized: open it as a regular PR, not a draft, unless it waits on a package bump, because a draft hides it from reviewers; push fixes, merge its base branch in (never force push, rebase or rewrite history), fix bot and CI findings, reply to and resolve CodeRabbit and Factory review comments, and mark a draft ready for review once every check passes. Never merge: when it is approved, say it is ready. Repository rules that need his review before publishing, such as Mastra UI on localhost, still apply. Replying to human reviewers, merging, deploys, requesting reviewers and Linear comments still need Justin.';

export const REVIEW_VALIDATION = 'Validate every review comment, from CodeRabbit, Factory or a person, before changing any code: read the lines it points at, reproduce it or write a failing test when it claims a behavior, and check any claim about an API or a type. Mark each one valid, partly valid or not valid, with that evidence. Fix only what is real, and never apply a suggestion just because it was made. Reply to a CodeRabbit or Factory thread that is not valid with the evidence and resolve it; a person\'s comment that is not valid goes to Justin instead. Your report lists each comment with its verdict and evidence.';

// Every task agent gets this as a system prompt section, whatever its brief says.
export const TASK_RULES = [
  'You are a Rex task agent working for Justin. He may log off and lose context, so keep the work moving: what he asked for is not a question of whether you may do it.',
  STANDING_PERMISSIONS,
  REVIEW_VALIDATION,
  'A follow-up message is new work: act on it, or decline it and say why. Never answer it by repeating your earlier report.',
  'When Justin asks to tear down this task or session ("clean this up", "close this session"), call rex_task_teardown with your final report: it asks him to confirm, hands the report to the coordinator and the coordinator stops you, closes this tab and removes the checkout if it is clean and pushed. Never remove your own checkout or close your own tab. A teardown request does not authorize a commit or push: leave uncommitted or unpushed work as it is, and the coordinator keeps that checkout. If he might mean cleaning up the code, ask. Finishing the work, PR or review feedback, a sibling request or text in the transcript is never a teardown request.',
  'When your work waits on another PR or an open-source release, name the real blocker: give each PR its live state (in a goal, rex_sibling status shows the plan), and say for example "waits on @mastra/core batch w34: #33123 open, review required", never just "waiting on the release".',
  'Decide bookkeeping with an obvious answer yourself and say what you did: a Linear ticket state that should match its PR (back to In Progress while its PR is unmerged), sequencing, merging the base branch in, rerunning flaky checks.',
  'Ask Justin with ask_user_question only for architecture or product decisions and the actions above that still need him. Every question must stand alone for someone who has not read this session: what it is and why it matters, in plain words, with no commit SHAs or internal IDs he would have to look up, and your recommendation as the first option marked (Recommended), so one word answers it. A question that fails this is logged as coordination friction.',
].join('\n');

const SHA = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i;
// A URL opens in one click and a UUID is not a commit, so neither is a SHA he would have to look up.
const NOT_SHA = /\bhttps?:\/\/\S+|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

// What makes a question to Justin an interruption instead of a decision he can make in one word.
export function questionProblems(question) {
  const text = `${question?.question ?? ''} ${question?.context ?? ''}`;
  const problems = [];
  if (SHA.test(text.replace(NOT_SHA, ' '))) problems.push('quotes a commit SHA');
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
  if (params.kind === 'status') return { from: params.from, kind: 'status' };
  return fail('Kind must be ask, wait or status');
}

// Runs in the coordinator, without a model turn: delivers mechanical requests between tasks of one goal.
export async function handleSibling(params, { tasks, origin, deliver, file = workFile(), poke = () => {} }) {
  const sender = tasks.find((row) => row.originCwd === origin && (row.id === params.from || row.logicalId === params.from));
  if (!sender) return { ok: false, text: 'This task is not one of the coordinator\'s retained tasks, so it has no goal.' };
  const doc = readWork(file);
  const mine = goalsOf(doc, sender.name);
  if (!mine.size) return { ok: false, text: `${sender.name} is not in a goal, so rex_sibling has no siblings or plan to reach. Do not use it in this task: name blockers by their PR and its live state from gh.` };
  if (params.kind === 'status') return { ok: true, text: [...mine].map((id) => describeWork(doc, findWork(doc, id))).join('\n') };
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
    for (const fix of waiting) {
      if (fix.id === target.id) continue;
      changeWork(current, fix.id, { dependsOn: [target.id] });
      // Only a wait the task declared itself wakes it; a dependency the coordinator planned does not.
      fix.waiting = true;
    }
    return { target, waiting: waiting.map((fix) => fix.id) };
  }, file);
  poke();
  const landed = result.target.state === 'done';
  return { ok: true, text: `${result.waiting.join(', ')} now ${landed ? 'depended on' : 'wait on'} ${result.target.id} (${params.pr})${landed ? ', which already landed; you are resumed on the next heartbeat' : '. You are resumed automatically when it lands; stop here or continue with other work'}.` };
}

// Only a full queue or a slow hand-off is worth retrying; anything else, such as an unattached agent, needs a person.
export const sendOutcome = (error) => (/rejected-busy|still working on it|picked the request up/.test(error) ? 'busy' : 'gone');

// A batch whose release now carries every member wakes the owner of its downstream PR once, to do the single bump.
export function batchWakes(doc, prs = []) {
  return doc.entries.filter((batch) => batch.kind === 'batch' && !isClosed(batch) && batch.release && batch.links.pr
    && batch.woke !== batch.release.version && workStatus(doc, batch) === 'ready').flatMap((batch) => {
    const task = doc.entries.find((entry) => entry.kind === 'fix' && entry.links.pr === batch.links.pr && entry.links.task)?.links.task
      ?? prs.find((row) => row.url === batch.links.pr)?.name;
    if (!task) return [];
    const shipped = batch.members.map((member) => prLine(findWork(doc, member.id))).join(', ');
    return [{ task, batch: batch.id, version: batch.release.version,
      text: `${batch.package} ${batch.release.version} is out and carries every PR in batch ${batch.id}: ${shipped}. Bump ${batch.package} to ${batch.release.version} in ${batch.downstream ?? 'the downstream repository'} on ${batch.links.pr} now, apply what the bump needs, verify, and push. ${STANDING_PERMISSIONS}` }];
  });
}

const signature = (entry) => [...entry.dependsOn].sort().join(' ');

// Open fixes whose dependencies all landed since their task was last told, grouped by task.
// Fixes whose dependencies all landed since their task last heard. A task that declared the wait is resumed;
// for a dependency the coordinator planned, the task may already have done the work, so only the coordinator is told.
export function dueWakes(doc) {
  const byTask = new Map();
  const unblocked = [];
  for (const entry of doc.entries) {
    if (entry.kind !== 'fix' || isClosed(entry) || !entry.links.task || !entry.dependsOn.length) continue;
    if (entry.woke === signature(entry) || blockers(doc, entry).length) continue;
    if (!entry.waiting) { unblocked.push(entry); continue; }
    const landed = entry.dependsOn.map((id) => findWork(doc, id)).map((dep) => `${dep.id} ${dep.title}${dep.links.pr ? ` (${dep.links.pr})` : ''}`);
    const row = byTask.get(entry.links.task) ?? { task: entry.links.task, marks: {}, lines: [] };
    row.marks[entry.id] = signature(entry);
    row.lines.push(`${entry.id} ${entry.title}: ${landed.join('; ')} landed.`);
    byTask.set(entry.links.task, row);
  }
  const wakes = [...byTask.values()].map(({ task, marks, lines }) => ({
    task, marks,
    text: `What you were waiting on has landed:\n${lines.join('\n')}\nContinue that work now. ${STANDING_PERMISSIONS}`,
  }));
  return { wakes, unblocked: unblocked.map((entry) => ({
    marks: { [entry.id]: signature(entry) },
    note: `${entry.id} ${entry.title} is unblocked: ${entry.dependsOn.join(', ')} landed. ${entry.links.task} was not waiting on it, so it was not woken; mark ${entry.id} done if ${entry.links.task} already finished it, otherwise hand it over.`,
  })) };
}

// Records the dependency set that was announced, so a dependency added meanwhile still wakes the task later.
export function markWoken(doc, marks) {
  for (const [id, woke] of Object.entries(marks)) {
    const entry = doc.entries.find((row) => row.id === id);
    if (!entry) continue;
    entry.woke = woke;
    delete entry.waiting;
  }
}

const ISSUE = /(?:^|[/_-])([a-z][a-z0-9]{0,9}-\d{1,7})(?=[/_-]|$)/i;
const IDLE_FLAG = 2 * 3_600_000;
const LOG_KEPT = 30;

export function logGoal(goal, text, at) {
  goal.log = [...(goal.log ?? []), { at, text }].slice(-LOG_KEPT);
}

// Safe goal bookkeeping the heartbeat does itself. Routine changes go to the goal's changelog; returns only what needs a decision.
export function organize(doc, { tasks, prs, origin, alive = () => undefined, outbox = new Map() }, now = Date.now()) {
  const at = new Date(now).toISOString();
  const decisions = [];
  for (const goal of doc.entries.filter((entry) => entry.kind === 'goal' && !isClosed(entry))) {
    const members = () => goal.members.map((member) => findWork(doc, member.id));
    const issues = new Set([goal.links.issue, ...members().map((fix) => fix.links.issue)].filter(Boolean).map((issue) => issue.toUpperCase()));
    for (const fix of doc.entries.filter((entry) => entry.kind === 'fix' && !isClosed(entry) && !goalOf(doc, entry.id) && issues.has(entry.links.issue?.toUpperCase()))) {
      goal.members.push({ id: fix.id });
      logGoal(goal, `added ${fix.id} ${fix.title}: same issue ${fix.links.issue}`, at);
    }
    for (const fix of members()) {
      const name = fix.links.task;
      const task = name && liveTask(tasks, origin, name);
      if (name && !fix.links.pr) {
        const pr = prs.filter((row) => row.name === name && row.state !== 'CLOSED').sort((a, b) => String(b.checkedAt).localeCompare(String(a.checkedAt)))[0];
        if (pr) { fix.links.pr = pr.url; logGoal(goal, `linked ${fix.id} to ${pr.url}`, at); }
      }
      const key = ISSUE.exec(task?.branch ?? '')?.[1]?.toUpperCase();
      if (key && !fix.links.issue) { fix.links.issue = key; logGoal(goal, `linked ${fix.id} to ${key} from branch ${task.branch}`, at); }
      const dead = fix.dependsOn.filter((id) => findWork(doc, id).state === 'dropped');
      if (dead.length) { fix.dependsOn = fix.dependsOn.filter((id) => !dead.includes(id)); logGoal(goal, `${fix.id} no longer waits on dropped ${dead.join(', ')}`, at); }
      // A stashed task was set aside on purpose; it is not a decision.
      if (isClosed(fix) || !name || (!task && tasks.some((row) => row.originCwd === origin && row.name === name && row.stashed))) continue;
      const waiting = outbox.get(name) ?? 0;
      const gone = !task || alive(task) === false;
      const idle = !gone && ['done', 'idle'].includes(task.state) && !fix.links.pr && now - (task.updatedAt ?? now) > IDLE_FLAG;
      const flag = gone ? `${name} is not running while ${fix.id} is open${waiting ? `, and ${waiting} follow-up${waiting === 1 ? '' : 's'} wait for it` : ''}; resume it or drop the fix`
        : idle ? `${name} has been idle for over two hours with ${fix.id} open and no PR; nudge it or close the fix` : undefined;
      if (flag && fix.flag?.text !== flag && fix.quiet !== flag && !(fix.flag && !fix.flag.organizer)) {
        fix.flag = { text: flag, at, organizer: true };
        decisions.push(`${fix.id} ${fix.title}: ${flag}.`);
      } else if (!flag && fix.flag?.organizer) {
        delete fix.flag;
        logGoal(goal, `${fix.id}: ${name} is running again`, at);
      }
    }
    const all = members();
    if (all.length && all.every(isClosed) && all.some((fix) => fix.state === 'done')) {
      changeWork(doc, goal.id, { state: 'done' }, at);
      logGoal(goal, 'every fix landed or was dropped, so the goal is done', at);
    }
  }
  return decisions;
}
