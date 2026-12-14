import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { cleanText, processBirth } from './tasks.ts';

export const workFile = () => process.env.REX_WORK_FILE ?? join(homedir(), '.rex', 'work.json');
export const STATES = ['open', 'active', 'done', 'dropped'];
const KINDS = ['fix', 'batch', 'goal'];
export const FRICTION = ['relay', 'stale', 'interrupt', 'other'];
const FRICTION_KEPT = 200;
const FRICTION_EVERY = 24 * 3_600_000;
const CLOSED = ['done', 'dropped'];
const ID = /^w[1-9]\d{0,8}$/;
const LINKS = {
  repo: /^[^\p{Cc}]{1,300}$/u,
  issue: /^(?:[A-Za-z][A-Za-z0-9]{0,9}-\d{1,7}|https:\/\/linear\.app\/\S{1,300})$/,
  task: /^[\w.-]{1,100}$/,
  pr: /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/,
};

const fail = (message) => { throw new Error(message); };
const text = (value, limit, name) => {
  const clean = cleanText(value);
  if (!clean || clean.length > limit) fail(`${name} must be 1 to ${limit} characters.`);
  return clean;
};

export const emptyWork = () => ({ version: 1, next: 1, entries: [] });
export const findWork = (doc, id) => doc.entries.find((entry) => entry.id === id) ?? fail(`No work entry ${cleanText(id)}.`);
export const isClosed = (entry) => CLOSED.includes(entry.state);
const groupOf = (kind) => (doc, id) => doc.entries.find((entry) => entry.kind === kind && entry.state !== 'dropped' && entry.members.some((member) => member.id === id));
export const batchOf = groupOf('batch');
export const goalOf = groupOf('goal');

export function validateWork(doc) {
  if (doc?.version !== 1 || !Number.isSafeInteger(doc.next) || doc.next < 1 || !Array.isArray(doc.entries)) fail('Unknown work queue format.');
  const byId = new Map();
  for (const entry of doc.entries) {
    if (!ID.test(entry?.id) || byId.has(entry.id) || Number(entry.id.slice(1)) >= doc.next) fail(`Invalid or duplicate work ID ${cleanText(entry?.id)}.`);
    byId.set(entry.id, entry);
  }
  const owners = new Map();
  for (const entry of doc.entries) {
    if (!KINDS.includes(entry.kind) || !STATES.includes(entry.state)) fail(`${entry.id} has an unknown kind or state.`);
    text(entry.title, 300, `${entry.id} title`);
    if (entry.note !== undefined) text(entry.note, 4000, `${entry.id} note`);
    for (const [key, value] of Object.entries(entry.links ?? fail(`${entry.id} has no links object.`))) {
      if (!LINKS[key]?.test(value)) fail(`${entry.id} has an invalid ${cleanText(key)} link.`);
    }
    if (entry.flag !== undefined) text(entry.flag.text, 500, `${entry.id} flag`);
    for (const field of ['quiet', 'cleanup']) if (entry[field] !== undefined) text(entry[field], 500, `${entry.id} ${field}`);
    if (![undefined, true].includes(entry.waiting)) fail(`${entry.id} has an invalid waiting flag.`);
    if (entry.prState !== undefined) text(entry.prState.state, 20, `${entry.id} PR state`);
    if (entry.opened !== undefined && !(Array.isArray(entry.opened) && entry.opened.every((row) => LINKS.pr.test(row?.url)))) fail(`${entry.id} has an invalid list of opened PRs.`);
    if (entry.log !== undefined && !(entry.kind === 'goal' && Array.isArray(entry.log) && entry.log.every((row) => !Number.isNaN(Date.parse(row?.at)) && text(row.text, 500, `${entry.id} log`)))) fail(`${entry.id} has an invalid changelog.`);
    if (entry.dismissed !== undefined && !(Array.isArray(entry.dismissed) && entry.dismissed.every((url) => LINKS.pr.test(url)))) fail(`${entry.id} has invalid dismissed flags.`);
    if (entry.merged !== undefined && !Number.isSafeInteger(entry.merged.number)) fail(`${entry.id} has invalid merge evidence.`);
    if (!Array.isArray(entry.dependsOn)) fail(`${entry.id} has no dependency list.`);
    for (const id of entry.dependsOn) if (id === entry.id || !byId.has(id)) fail(`${entry.id} depends on unknown work ${cleanText(id)}.`);
    if (entry.woke !== undefined) text(entry.woke, 200, `${entry.id} wake marker`);
    if (entry.kind === 'fix') {
      if (entry.members || entry.steps || entry.release) fail(`${entry.id} is a fix; only batches and goals include work.`);
      continue;
    }
    if (!Array.isArray(entry.members) || (entry.kind === 'batch') !== Array.isArray(entry.steps)) fail(`${entry.id} is missing its members or steps.`);
    if (entry.kind === 'goal' && (entry.release || entry.package || entry.downstream)) fail(`${entry.id} is a goal; only batches have a package or release.`);
    for (const member of entry.members) {
      if (byId.get(member?.id)?.kind !== 'fix') fail(`${entry.id} can only include fixes; ${cleanText(member?.id)} is not one.`);
      if (member.included !== undefined) text(member.included.version, 100, `${member.id} release`);
      if (entry.state === 'dropped') continue;
      const key = `${entry.kind} ${member.id}`;
      if (owners.has(key)) fail(`${member.id} would be in both ${owners.get(key)} and ${entry.id}; a fix belongs to one ${entry.kind}.`);
      owners.set(key, entry.id);
    }
    if (entry.kind === 'goal') continue;
    for (const step of entry.steps) {
      text(step?.text, 300, `${entry.id} step`);
      if (step.done !== true && step.done !== false) fail(`${entry.id} has a step without a done flag.`);
    }
    if (entry.release !== undefined) text(entry.release.version, 100, `${entry.id} release`);
  }
  const visited = new Map();
  const visit = (id, path) => {
    if (visited.get(id) === 'done') return;
    if (visited.get(id) === 'open') fail(`That would make a dependency cycle: ${[...path.slice(path.indexOf(id)), id].join(' -> ')}.`);
    visited.set(id, 'open');
    const entry = byId.get(id);
    for (const next of [...entry.dependsOn, ...(entry.members ?? []).map((member) => member.id)]) visit(next, [...path, id]);
    visited.set(id, 'done');
  };
  for (const id of byId.keys()) visit(id, []);
  if (doc.friction !== undefined) {
    if (!Array.isArray(doc.friction)) fail('Friction log must be a list.');
    for (const row of doc.friction) {
      if (!FRICTION.includes(row?.kind) || Number.isNaN(Date.parse(row.at)) || ![undefined, true].includes(row.reviewed) || ![undefined, true].includes(row.resolved)) fail('Friction log has an invalid entry.');
      if (row.id !== undefined && !/^f[1-9]\d*$/.test(row.id)) fail('Friction log has an invalid entry ID.');
      if (row.fix !== undefined && !byId.has(row.fix)) fail(`Friction ${row.id} is linked to unknown work ${cleanText(row.fix)}.`);
      text(row.text, 500, 'Friction');
      if (row.task !== undefined) text(row.task, 100, 'Friction task');
    }
  }
  return doc;
}

export function blockers(doc, entry) {
  const out = waitsOn(doc, entry);
  if (entry.kind === 'goal') {
    for (const member of entry.members) {
      const fix = findWork(doc, member.id);
      if (fix.state !== 'done' && fix.state !== 'dropped') out.push(`${member.id} has not landed (${fix.state})`);
    }
    return out;
  }
  if (entry.kind !== 'batch') return out;
  if (!entry.members.length) out.push('includes no work yet');
  for (const member of entry.members) {
    const fix = findWork(doc, member.id);
    if (fix.state === 'dropped') out.push(`${member.id} was dropped; remove it from the batch or reopen it`);
    else if (fix.state !== 'done') out.push(`${member.id} has not landed upstream (${fix.state})`);
  }
  if (!entry.release) out.push(`${entry.package ?? 'package'} release not recorded`);
  else for (const member of entry.members) if (member.included?.version !== entry.release.version) out.push(`${member.id} not confirmed in ${entry.release.version}`);
  return out;
}

const REVIEW = { REVIEW_REQUIRED: 'review required', APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested' };

// A fix's PR as the heartbeat last saw it, such as "#33123 (open, review required, checks passing)".
export function prLine(fix) {
  const number = /\/pull\/(\d+)$/.exec(fix.links.pr ?? '')?.[1];
  if (!number) return `${fix.id} (no PR yet)`;
  if (fix.state === 'done') return `#${number} (merged)`;
  const seen = fix.prState;
  if (!seen) return `#${number} (not checked yet)`;
  return `#${number} (${[seen.state.toLowerCase(), seen.draft ? 'draft' : '', REVIEW[seen.review] ?? '', seen.checks ? `checks ${seen.checks}` : ''].filter(Boolean).join(', ')})`;
}

// A task's PRs in other repositories, such as "mastra#33206 (merged)".
const openedLine = (row) => `${/github\.com\/[\w.-]+\/([\w.-]+)\//.exec(row.url)[1]}${prLine({ id: '', links: { pr: row.url }, prState: row.seen, state: row.seen?.state === 'MERGED' ? 'done' : 'open' })}`;
export const openedPrs = (fix) => (fix.opened ?? []).map(openedLine).join(', ');

// Records a PR a task opened on that task's newest open fix: as its PR when it has none, otherwise in its opened list.
export function recordOpenedPr(doc, task, url, now = new Date().toISOString()) {
  if (!LINKS.pr.test(url)) return undefined;
  const fix = doc.entries.filter((entry) => entry.kind === 'fix' && !isClosed(entry) && entry.links.task === task)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
  if (!fix || fix.links.pr === url || fix.opened?.some((row) => row.url === url)) return fix;
  if (fix.links.pr) fix.opened = [...(fix.opened ?? []), { url }]; else fix.links.pr = url;
  fix.updatedAt = now;
  return fix;
}

// Waiting on a batch means waiting on its member PRs and then its release, so name each one instead of "the release".
function batchLine(doc, batch) {
  const members = batch.members.map((member) => findWork(doc, member.id));
  const where = members.every((fix) => fix.state === 'done') && members.length
    ? batch.release ? `released in ${batch.release.version}, not landed in ${batch.downstream ?? 'its downstream'} yet` : 'every PR merged, waiting for a release that includes them'
    : members.length ? members.map(prLine).join(', ') : 'no PRs in it yet';
  return `waits on ${batch.package ?? 'package'} batch ${batch.id}: ${where}`;
}

function waitsOn(doc, entry) {
  const out = [];
  for (const id of entry.dependsOn) {
    const dependency = findWork(doc, id);
    if (dependency.state === 'dropped') out.push(`${id} was dropped; remove the dependency or reopen it`);
    else if (dependency.state !== 'done') out.push(dependency.kind === 'batch' ? batchLine(doc, dependency) : `waits on ${id} ${dependency.title} (${dependency.state})`);
  }
  return out;
}

export function workStatus(doc, entry) {
  if (isClosed(entry)) return entry.state;
  if ((entry.kind === 'goal' ? waitsOn(doc, entry) : blockers(doc, entry)).length) return 'blocked';
  if (entry.kind === 'goal') return entry.state;
  return entry.kind === 'batch' ? 'ready' : entry.state;
}

const defaultSteps = (pkg, downstream) => [
  `Bump ${pkg ?? 'the package'} in ${downstream ?? 'the downstream repository'}`,
  'Apply the integration changes it needs',
  'Verify everything together',
  'Open one PR',
];

export function addWork(doc, input, now = new Date().toISOString()) {
  const kind = cleanText(input.kind) || 'fix';
  if (!KINDS.includes(kind)) fail('Kind must be fix, batch or goal.');
  const entry = { id: `w${doc.next}`, kind, title: text(input.title, 300, 'Title'), state: 'open', links: {}, dependsOn: [], createdAt: now, updatedAt: now };
  if (kind === 'batch') Object.assign(entry, { members: [], steps: [] });
  if (kind === 'goal') entry.members = [];
  doc.next += 1;
  doc.entries.push(entry);
  const steps = kind === 'batch' && !input.steps?.length ? defaultSteps(cleanText(input.package) || undefined, cleanText(input.downstream) || undefined) : input.steps;
  return changeWork(doc, entry.id, { ...input, title: undefined, steps }, now);
}

export function changeWork(doc, id, changes, now = new Date().toISOString()) {
  const entry = findWork(doc, id);
  const batch = entry.kind === 'batch';
  const only = (field) => { if (!batch) fail(`${id} is a ${entry.kind}; only batches have ${field}.`); };
  if (changes.title !== undefined) entry.title = text(changes.title, 300, 'Title');
  if (changes.note !== undefined) {
    if (cleanText(changes.note)) entry.note = text(changes.note, 4000, 'Note'); else delete entry.note;
  }
  for (const key of Object.keys(LINKS)) {
    if (changes[key] === undefined) continue;
    const value = cleanText(changes[key]);
    if (value && !LINKS[key].test(value)) fail(`${cleanText(changes[key])} is not a valid ${key} link.`);
    if (value) entry.links[key] = value; else delete entry.links[key];
    if (key === 'pr') delete entry.flag;
  }
  // An organizer flag has no PR to remember, so its text is what stays dismissed.
  if (changes.dismissFlag && entry.flag?.organizer) entry.quiet = entry.flag.text;
  if (changes.dismissFlag && entry.flag) {
    entry.dismissed = [...new Set([...(entry.dismissed ?? []), entry.flag.pr].filter(Boolean))];
    delete entry.flag;
  }
  // An empty value clears, and clearing what this kind cannot have is a no-op, so placeholder arguments pass.
  for (const field of ['package', 'downstream']) {
    if (changes[field] === undefined) continue;
    if (!cleanText(changes[field])) { delete entry[field]; continue; }
    only(`a ${field}`);
    entry[field] = text(changes[field], 200, field);
  }
  if (changes.goal !== undefined) {
    const next = cleanText(changes.goal);
    if (entry.kind !== 'fix' && next) fail(`${id} is a ${entry.kind}; only fixes join a goal.`);
    const current = goalOf(doc, id);
    if (next && findWork(doc, next).kind !== 'goal') fail(`${next} is not a goal.`);
    if (current && current.id !== next) current.members = current.members.filter((row) => row.id !== id);
    if (next && current?.id !== next) findWork(doc, next).members.push({ id });
  }
  if (changes.members?.length || changes.removeMembers?.length) {
    if (entry.kind === 'fix') fail(`${id} is a fix; only batches and goals include work.`);
    if (isClosed(entry)) fail(`${id} is ${entry.state}; reopen it before changing what it includes.`);
    for (const member of changes.removeMembers ?? []) {
      if (!entry.members.some((row) => row.id === member)) fail(`${cleanText(member)} is not in ${id}.`);
      entry.members = entry.members.filter((row) => row.id !== member);
    }
    for (const member of changes.members ?? []) {
      const kind = findWork(doc, member).kind;
      if (kind !== 'fix') fail(`${member} is a ${kind}; ${entry.kind === 'goal' ? 'goals' : 'batches'} include fixes only.`);
      if (!entry.members.some((row) => row.id === member)) entry.members.push({ id: member });
    }
  }
  for (const dependency of changes.removeDependsOn ?? []) {
    if (!entry.dependsOn.includes(dependency)) fail(`${id} does not depend on ${cleanText(dependency)}.`);
    entry.dependsOn = entry.dependsOn.filter((row) => row !== dependency);
  }
  for (const dependency of changes.dependsOn ?? []) {
    findWork(doc, dependency);
    if (!entry.dependsOn.includes(dependency)) entry.dependsOn.push(dependency);
  }
  if (changes.steps?.length) {
    only('steps');
    entry.steps.push(...changes.steps.map((step) => ({ text: text(step, 300, 'Step'), done: false })));
  }
  for (const [field, done] of [['check', true], ['uncheck', false]]) {
    for (const number of changes[field] ?? []) {
      only('steps');
      const step = entry.steps[number - 1] ?? fail(`${id} has no step ${cleanText(number)}; it has ${entry.steps.length}.`);
      step.done = done;
    }
  }
  if (cleanText(changes.state)) {
    if (!STATES.includes(changes.state)) fail(`State must be one of ${STATES.join(', ')}.`);
    if (changes.state === 'done' && entry.state !== 'done') {
      const open = [...blockers(doc, entry), ...(batch ? entry.steps.flatMap((step, index) => (step.done ? [] : [`step ${index + 1} not done: ${step.text}`])) : [])];
      if (open.length) fail(`${id} cannot be done yet: ${open.join('; ')}.`);
    }
    if (changes.state === 'done' && entry.state !== 'done') entry.doneAt = now;
    entry.state = changes.state;
    if (isClosed(entry)) delete entry.flag;
  }
  entry.updatedAt = now;
  return entry;
}

// Coordination friction: a task blocked on a relay, stale state, or Justin interrupted for a non-question.
// An entry stays open until the fix it is linked to is done, so friction is fixed rather than only proposed.
export function logFriction(doc, { kind, text: what, task }, now = new Date().toISOString()) {
  if (!FRICTION.includes(kind)) fail(`Friction kind must be one of ${FRICTION.join(', ')}.`);
  numberFriction(doc);
  const row = { id: `f${doc.frictionNext}`, kind, text: text(what, 500, 'Friction'), at: now };
  doc.frictionNext += 1;
  if (cleanText(task)) row.task = text(task, 100, 'Friction task');
  doc.friction = [...(doc.friction ?? []), row].slice(-FRICTION_KEPT);
  return row;
}

// Entries logged before they had IDs get theirs on the next change.
function numberFriction(doc) {
  doc.frictionNext ??= 1;
  for (const row of doc.friction ?? []) {
    if (row.id) continue;
    row.id = `f${doc.frictionNext}`;
    doc.frictionNext += 1;
  }
}

// reviewed is the older way of closing an entry without a fix.
export const openFriction = (doc) => (doc.friction ?? []).filter((row) => !row.reviewed && !row.resolved);

const frictionRows = (doc, ids) => {
  numberFriction(doc);
  if (!ids?.length) fail('Name the friction entries, such as f3.');
  return ids.map((id) => doc.friction.find((row) => row.id === id) ?? fail(`No friction entry ${cleanText(id)}.`));
};

export function linkFriction(doc, fixId, ids) {
  if (findWork(doc, fixId).kind !== 'fix') fail(`${fixId} is not a fix; friction is fixed by a fix.`);
  const rows = frictionRows(doc, ids);
  for (const row of rows) row.fix = fixId;
  return rows;
}

// For an entry that needs no fix, such as a one-off; the digest stops mentioning it.
export function dismissFriction(doc, ids) {
  const rows = frictionRows(doc, ids);
  for (const row of rows) row.resolved = true;
  return rows;
}

const doneAt = (fix) => fix.merged?.at ?? fix.doneAt ?? fix.updatedAt;

// One status per pattern: unfiled entries, fixes in progress, fixes that landed (reported once, then closed) and regressions.
export function frictionStatus(doc) {
  const unfiled = [];
  const byFix = new Map();
  for (const row of openFriction(doc)) {
    const fix = row.fix && doc.entries.find((entry) => entry.id === row.fix);
    if (!fix) { unfiled.push(row); continue; }
    const regression = fix.state === 'done' && Date.parse(row.at) > Date.parse(doneAt(fix));
    const status = regression ? 'regression' : fix.state === 'done' ? 'fixed' : fix.state === 'dropped' ? 'dropped' : 'fixing';
    const key = `${fix.id} ${status}`;
    if (!byFix.has(key)) byFix.set(key, { fix, status, rows: [] });
    byFix.get(key).rows.push(row);
  }
  return { unfiled, patterns: [...byFix.values()] };
}

// At most once a day while anything is open. Entries whose fix landed are reported once more as fixed, then closed.
export function frictionDue(doc, now = Date.now()) {
  if (!openFriction(doc).length || now - Date.parse(doc.frictionSurfacedAt ?? 0) < FRICTION_EVERY) return undefined;
  numberFriction(doc);
  doc.frictionSurfacedAt = new Date(now).toISOString();
  const status = frictionStatus(doc);
  for (const pattern of status.patterns.filter((row) => row.status === 'fixed')) for (const row of pattern.rows) row.resolved = true;
  return status;
}

export const describeFriction = (rows) => rows.map((row) => `${row.id ?? '-'} ${row.at.slice(0, 16).replace('T', ' ')} ${row.kind}${row.task ? ` (${row.task})` : ''}: ${row.text}`).join('\n');

const proof = (fix) => [fix.links.pr, fix.merged?.sha?.slice(0, 7)].filter(Boolean).join(', ');

export function describeFrictionStatus({ unfiled, patterns }) {
  const lines = [];
  if (unfiled.length) lines.push(`Not filed yet:\n${describeFriction(unfiled)}`);
  for (const { fix, status, rows } of patterns) {
    const ids = rows.map((row) => row.id).join(', ');
    const owner = fix.links.task ? `task ${fix.links.task}` : 'no owner yet';
    lines.push({
      fixing: `fixing in ${fix.id} (${owner}): ${fix.title} [${ids}]`,
      fixed: `fixed in ${fix.id}${proof(fix) ? ` (${proof(fix)})` : ''}: ${fix.title} [${ids}]`,
      regression: `regression after ${fix.id} landed: ${fix.title} [${ids}]\n${describeFriction(rows)}`,
      dropped: `${fix.id} was dropped but its friction is still open: ${fix.title} [${ids}]`,
    }[status]);
  }
  return lines.join('\n');
}

export function recordRelease(doc, id, { version, evidence, included = [] }, now = new Date().toISOString()) {
  const entry = findWork(doc, id);
  if (entry.kind !== 'batch') fail(`${id} is a fix; releases are recorded on batches.`);
  if (isClosed(entry)) fail(`${id} is ${entry.state}; reopen it before recording a release.`);
  const name = text(version, 100, 'Version');
  const proof = text(evidence, 1000, 'Evidence');
  if (entry.release?.version !== name) entry.release = { version: name, evidence: proof, at: now };
  for (const memberId of included) {
    const member = entry.members.find((row) => row.id === memberId) ?? fail(`${cleanText(memberId)} is not in ${id}.`);
    const fix = findWork(doc, memberId);
    if (fix.state !== 'done') fail(`${memberId} has not landed (${fix.state}); mark it done before confirming it shipped in ${name}.`);
    member.included = { version: name, evidence: proof, at: now };
  }
  entry.updatedAt = now;
  return entry;
}

export function describeWork(doc, entry) {
  const links = Object.entries(entry.links).map(([key, value]) => `${key} ${value}`);
  const lines = [`${entry.id} ${entry.kind} [${workStatus(doc, entry)}] ${entry.title}${links.length ? ` (${links.join(', ')})` : ''}`];
  if (entry.note) lines.push(`  note: ${entry.note}`);
  if (entry.flag) lines.push(`  check: ${entry.flag.text} (${entry.flag.pr ?? 'no link'})`);
  if (entry.opened?.length) lines.push(`  also opened: ${openedPrs(entry)}`);
  if (entry.kind === 'batch') {
    if (entry.package || entry.downstream) lines.push(`  delivers ${entry.package ?? 'a package'} to ${entry.downstream ?? 'its downstream repository'}`);
    const members = entry.members.map((member) => {
      const fix = findWork(doc, member.id);
      return `${member.id} ${fix.title} (${fix.state}${member.included ? `, in ${member.included.version}` : ''})`;
    });
    lines.push(`  includes: ${members.join('; ') || 'nothing yet'}`);
    if (entry.release) lines.push(`  release: ${entry.release.version} (${entry.release.evidence})`);
    lines.push(`  steps: ${entry.steps.map((step, index) => `${index + 1}.[${step.done ? 'x' : ' '}] ${step.text}`).join('  ')}`);
  }
  if (entry.kind === 'goal') {
    lines.push(`  landing plan:${entry.members.length ? '' : ' nothing yet'}`);
    entry.members.forEach((member, index) => {
      const fix = findWork(doc, member.id);
      const links = ['task', 'pr', 'issue'].flatMap((key) => (fix.links[key] ? [`${key} ${fix.links[key]}`] : []));
      const waits = isClosed(fix) ? [] : blockers(doc, fix);
      const opened = openedPrs(fix);
      lines.push(`    ${index + 1}. ${fix.id} [${workStatus(doc, fix)}] ${fix.title}${links.length ? ` (${links.join(', ')})` : ''}${opened ? `; also opened ${opened}` : ''}${waits.length ? `; ${waits.join('; ')}` : ''}`);
    });
  }
  if (entry.dependsOn.length) lines.push(`  depends on: ${entry.dependsOn.join(', ')}`);
  const goal = entry.kind === 'fix' && goalOf(doc, entry.id);
  if (goal) lines.push(`  goal: ${goal.id} ${goal.title}`);
  const open = isClosed(entry) ? [] : entry.kind === 'goal' ? waitsOn(doc, entry) : blockers(doc, entry);
  if (open.length) lines.push(`  blocked by: ${open.join('; ')}`);
  return lines.join('\n');
}

export function workSummary(doc, { all = false } = {}) {
  const rows = doc.entries.filter((entry) => all || !isClosed(entry));
  if (!rows.length) return all ? 'The work queue is empty.' : 'Nothing open in the work queue.';
  return rows.map((entry) => describeWork(doc, entry)).join('\n');
}

export function readWork(file = workFile()) {
  if (!existsSync(file)) return emptyWork();
  let doc;
  try { doc = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { fail(`${file} is unreadable (${cleanText(error.message)}). It was left unchanged.`); }
  return validateWork(doc);
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Writes hold the lock for milliseconds, so an older lock was orphaned, for example by a put-back that raced its owner's exit.
const LOCK_LEASE = 30_000;

function staleLock(lock) {
  let owner;
  try {
    if (Date.now() - statSync(lock).mtimeMs > LOCK_LEASE) return true;
    owner = JSON.parse(readFileSync(lock, 'utf8'));
  } catch {
    try { return Date.now() - statSync(lock).mtimeMs > 5_000; } catch { return false; }
  }
  // kill(0) decides whether the owner exists; ps can come back empty under load, which must not read as a dead owner.
  try { process.kill(owner.pid, 0); } catch (error) { if (error.code === 'ESRCH') return true; }
  const birth = processBirth(owner.pid);
  return birth !== null && birth !== owner.birth;
}

// A lock judged stale is first moved aside and judged again there: by then the path may hold a newer
// holder's lock, and deleting it by path would let two writers in at once.
function reclaim(lock) {
  const aside = `${lock}.${randomUUID()}.stale`;
  try { renameSync(lock, aside); } catch { return; }
  if (!staleLock(aside)) {
    // A live holder's lock is put back; if another writer took the path meanwhile, the holder's commit check stops it.
    try { linkSync(aside, lock); } catch {}
  }
  unlinkSync(aside);
}

const holds = (lock, owner) => { try { return readFileSync(lock, 'utf8') === owner; } catch { return false; } };

export function updateWork(change, file = workFile(), wait = 2_000) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const owner = JSON.stringify({ pid: process.pid, birth: processBirth(process.pid), token: randomUUID() });
  for (const deadline = Date.now() + wait; ;) {
    try { writeFileSync(lock, owner, { flag: 'wx', mode: 0o600 }); break; } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (staleLock(lock)) { reclaim(lock); continue; }
    if (Date.now() > deadline) fail(`The work queue is busy; another process holds ${lock}. Try again.`);
    pause(25);
  }
  try {
    const doc = readWork(file);
    const result = change(doc);
    validateWork(doc);
    const temporary = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    if (!holds(lock, owner)) {
      unlinkSync(temporary);
      fail('Another process took the work queue lock while this change ran, so nothing was written. Try again.');
    }
    renameSync(temporary, file);
    return { doc, result };
  } finally {
    if (holds(lock, owner)) unlinkSync(lock);
  }
}
