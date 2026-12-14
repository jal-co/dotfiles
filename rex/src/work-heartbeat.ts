import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { isConnectivityError } from './pull-request-watcher.ts';
import { cleanText } from './tasks.ts';
import { changeWork, frictionDue, goalOf, isClosed, logFriction, readWork, recordRelease, updateWork, workFile, workStatus } from './work.ts';
import { batchWakes, dueWakes, logGoal, markWoken, organize } from './goals.ts';

const exec = promisify(execFile);
const PR = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;
const SEARCH_EVERY = 6 * 3_600_000;
const SEARCHES_PER_TICK = 5;
const COMMON = new Set(['should', 'would', 'could', 'there', 'their', 'about', 'after', 'before', 'with', 'from', 'into', 'when', 'that', 'this', 'than', 'then', 'them', 'they', 'have', 'make', 'some', 'more', 'also', 'later', 'upstream', 'downstream', 'address', 'issue', 'fixes', 'needs']);

export const command = async (file, args) => (await exec(file, args, {
  encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
  env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
})).stdout;

export function compareVersions(left, right) {
  const parse = (value) => {
    const cut = String(value).indexOf('-');
    return { core: String(cut < 0 ? value : value.slice(0, cut)).split('.').map(Number), pre: cut < 0 ? [] : value.slice(cut + 1).split('.') };
  };
  const [a, b] = [parse(left), parse(right)];
  for (let index = 0; index < 3; index += 1) if (a.core[index] !== b.core[index]) return a.core[index] - b.core[index];
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const [x, y] = [a.pre[index], b.pre[index]];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    return /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x < y ? -1 : 1;
  }
  return 0;
}

export function changelogLists(changelog, version, number) {
  const heading = new RegExp(`^## ${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm').exec(changelog);
  if (!heading) return undefined;
  return new RegExp(`/pull/${number}\\b|#${number}\\b`).test(changelog.slice(heading.index));
}

export const searchTerms = (title) => [...new Set(cleanText(title).toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) ?? [])].filter((word) => !COMMON.has(word)).slice(0, 4);

const PACKAGE = /^(?:@[\w.-]+\/)?[\w.-]+$/;
const COMMIT = /^[0-9a-f]{40}$/;
const githubOf = (repository) => /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(repository?.url ?? '')?.[1];
const localPath = (repo) => (isAbsolute(repo) ? repo : /^[\w.-]+$/.test(repo) && !/^\.+$/.test(repo) ? join(homedir(), 'dev', repo) : undefined);
const reason = (error) => cleanText(error.stderr || error.message).slice(0, 300);

async function githubRepository(repo, run) {
  if (!repo) return undefined;
  if (/^[\w.-]+\/[\w.-]+$/.test(repo)) return repo;
  if (!localPath(repo) || !existsSync(localPath(repo))) return undefined;
  const url = (await run('git', ['-C', localPath(repo), 'remote', 'get-url', 'origin'])).trim();
  return /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url)?.[1];
}

const FAILING = ['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];
const PASSING = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];

export function prSummary(pr) {
  const results = (pr.statusCheckRollup ?? []).map((check) => check.conclusion || check.state);
  const checks = !results.length ? undefined : results.some((result) => FAILING.includes(result)) ? 'failing' : results.every((result) => PASSING.includes(result)) ? 'passing' : 'running';
  const seen = { state: pr.state };
  if (pr.isDraft) seen.draft = true;
  if (pr.reviewDecision) seen.review = pr.reviewDecision;
  if (checks) seen.checks = checks;
  return seen;
}

async function checkFixes(doc, { run, now, searched, errors }) {
  const facts = [];
  let budget = SEARCHES_PER_TICK;
  for (const fix of doc.entries.filter((entry) => entry.kind === 'fix' && !isClosed(entry))) {
    try { budget = await checkFix(fix, { run, now, searched, facts, budget }); } catch (error) { errors.push(`${fix.id}: ${reason(error)}`); }
  }
  return facts;
}

async function checkFix(fix, { run, now, searched, facts, budget }) {
  for (const row of fix.opened ?? []) {
    const [, repo, number] = PR.exec(row.url);
    facts.push({ type: 'opened', id: fix.id, url: row.url, seen: prSummary(JSON.parse(await run('gh', ['pr', 'view', number, '-R', repo, '--json', 'state,isDraft,reviewDecision,statusCheckRollup']))) });
  }
  const linked = PR.exec(fix.links.pr ?? '');
  if (linked) {
    const pr = JSON.parse(await run('gh', ['pr', 'view', linked[2], '-R', linked[1], '--json', 'state,mergedAt,mergeCommit,isDraft,reviewDecision,statusCheckRollup']));
    facts.push({ type: 'pr', id: fix.id, seen: prSummary(pr) });
    if (pr.state === 'MERGED') facts.push({ type: 'merged', id: fix.id, pr: fix.links.pr, number: Number(linked[2]), at: pr.mergedAt, sha: pr.mergeCommit?.oid });
    if (pr.state === 'CLOSED') facts.push({ type: 'flag', id: fix.id, pr: fix.links.pr, text: `PR #${linked[2]} was closed without merging` });
    return budget;
  }
  if (budget <= 0 || now - (searched.get(fix.id) ?? 0) < SEARCH_EVERY) return budget;
  const repo = await githubRepository(fix.links.repo, run);
  if (!repo) return budget;
  searched.set(fix.id, now);
  const issue = /^[A-Za-z][A-Za-z0-9]{0,9}-\d{1,7}$/.test(fix.links.issue ?? '') ? fix.links.issue.toUpperCase() : undefined;
  const terms = issue ? [issue] : searchTerms(fix.title);
  if (terms.length < (issue ? 1 : 2)) return budget;
  const since = fix.createdAt.slice(0, 10);
  const found = JSON.parse(await run('gh', ['pr', 'list', '-R', repo, '--state', 'merged', '--search', `${terms.join(' ')} merged:>=${since}`, '--json', 'number,url,title,headRefName,mergedAt,mergeCommit', '--limit', '5']));
  const mention = issue && new RegExp(`(?<![A-Za-z0-9])${issue}(?![A-Za-z0-9])`, 'i');
  const named = mention && found.find((pr) => mention.test(`${pr.title} ${pr.headRefName}`));
  if (named) facts.push({ type: 'merged', id: fix.id, pr: named.url, number: named.number, at: named.mergedAt, sha: named.mergeCommit?.oid, link: true });
  else if (found[0]) facts.push({ type: 'flag', id: fix.id, pr: found[0].url, text: `may already be fixed by #${found[0].number} ${cleanText(found[0].title)}`, possible: true });
  return budget - 1;
}

async function checkBatches(doc, { run, errors }) {
  const facts = [];
  const cache = new Map();
  const once = (key, read) => {
    if (!cache.has(key)) cache.set(key, read());
    return cache.get(key);
  };
  for (const batch of doc.entries.filter((entry) => entry.kind === 'batch' && !isClosed(entry) && PACKAGE.test(entry.package ?? ''))) {
    try { await checkBatch(doc, batch, { run, facts, once }); } catch (error) { errors.push(`${batch.id}: ${reason(error)}`); }
  }
  return facts;
}

async function provenance(name, version, repo, run) {
  const exact = JSON.parse(await run('npm', ['view', `${name}@${version}`, 'version', 'gitHead', 'repository', '--json']));
  const source = githubOf(exact.repository);
  const problem = exact.version !== version ? `npm answered for ${exact.version}, not ${version}`
    : !source ? `${name}@${version} was published from an unknown repository`
      : source.toLowerCase() !== repo.toLowerCase() ? `${name}@${version} was published from ${source}, not ${repo}`
        : !COMMIT.test(exact.gitHead ?? '') ? `npm records no source commit for ${name}@${version}` : undefined;
  return { problem, commit: exact.gitHead, changelog: [exact.repository?.directory, 'CHANGELOG.md'].filter(Boolean).join('/') };
}

async function checkBatch(doc, batch, { run, facts, once }) {
  const info = JSON.parse(await once(`npm ${batch.package}`, () => run('npm', ['view', batch.package, 'dist-tags', 'repository', '--json'])));
  const version = [info['dist-tags']?.alpha, info['dist-tags']?.latest].filter(Boolean).sort(compareVersions).at(-1);
  const repo = githubOf(info.repository);
  // A release cannot carry a PR that has not merged, so checking one before every member merged only raises false flags.
  const merged = batch.members.length && batch.members.every((member) => doc.entries.find((entry) => entry.id === member.id)?.state === 'done');
  if (version && repo && merged) {
    const { problem, commit, changelog } = await once(`npm ${batch.package}@${version}`, () => provenance(batch.package, version, repo, run));
    if (problem) {
      facts.push({ type: 'release', id: batch.id, version, included: [], missing: [`${problem}, so what it contains cannot be confirmed; record the release with rex_work once you have checked it`] });
    } else {
      const text = await once(`gh ${repo} ${changelog} ${commit}`, () => run('gh', ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${changelog}?ref=${commit}`]));
      const included = [];
      const missing = [];
      for (const member of batch.members) {
        const fix = doc.entries.find((entry) => entry.id === member.id);
        const number = PR.exec(fix.links.pr ?? '')?.[2];
        if (fix.state !== 'done') continue;
        if (!number) { missing.push(`${fix.id} has no PR link to check`); continue; }
        const listed = changelogLists(text, version, number);
        if (listed === undefined) { missing.push(`the changelog has no ${version} section`); break; }
        if (listed) included.push(fix.id); else missing.push(`${fix.id} (#${number}) is not in ${version}`);
      }
      facts.push({ type: 'release', id: batch.id, version, evidence: `${repo} ${changelog} at ${commit}, the commit npm records for ${batch.package}@${version}, lists ${included.map((id) => `#${PR.exec(doc.entries.find((entry) => entry.id === id).links.pr)[2]}`).join(', ')} under ${version} or earlier`, included, missing });
    }
  }
  const target = batch.release?.version ?? version;
  const path = batch.downstream && localPath(batch.downstream);
  if (path && target && existsSync(path)) {
    await run('git', ['-C', path, 'fetch', '--quiet', 'origin']);
    const head = (await run('git', ['-C', path, 'rev-parse', '--abbrev-ref', 'origin/HEAD']).catch(() => 'origin/main')).trim();
    const pins = (await run('git', ['-C', path, 'grep', '-h', '-o', '-E', `"${batch.package.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}": *"[^"]+"`, head, '--', '*package.json']).catch(() => '')).split('\n')
      .flatMap((row) => /: *"([^"]+)"/.exec(row)?.[1] ?? []).filter((pin) => /^\d+\.\d+\.\d+/.test(pin));
    const pin = pins.sort(compareVersions).at(-1);
    if (pin) facts.push({ type: 'pinned', id: batch.id, pin, branch: head });
  }
  const downstreamPr = PR.exec(batch.links.pr ?? '');
  if (downstreamPr) {
    const pr = JSON.parse(await run('gh', ['pr', 'view', downstreamPr[2], '-R', downstreamPr[1], '--json', 'state']));
    if (pr.state === 'MERGED') facts.push({ type: 'landed', id: batch.id, how: `PR #${downstreamPr[2]} merged` });
  }
}

function apply(doc, facts, at, announced = new Set(), quiet = new Set()) {
  const notes = [];
  for (const fact of facts) {
    const entry = doc.entries.find((row) => row.id === fact.id);
    if (!entry || isClosed(entry)) continue;
    if (fact.type === 'opened') {
      const row = entry.opened?.find((opened) => opened.url === fact.url);
      if (row && JSON.stringify(row.seen) !== JSON.stringify(fact.seen)) row.seen = fact.seen;
      continue;
    }
    if (fact.type === 'pr') {
      if (JSON.stringify(entry.prState) !== JSON.stringify(fact.seen)) entry.prState = fact.seen;
      continue;
    }
    if (fact.type === 'merged') {
      if (fact.link && entry.links.pr) continue;
      if (!fact.link && entry.links.pr !== fact.pr) continue;
      entry.links.pr = fact.pr;
      entry.merged = { number: fact.number, at: fact.at, sha: fact.sha };
      delete entry.flag;
      try {
        changeWork(doc, entry.id, { state: 'done' }, at);
        const note = `${entry.id} ${entry.title}: PR #${fact.number} merged${fact.link ? ` (found by ${entry.links.issue})` : ''}, marked done.`;
        notes.push(note);
        if (announced.has(fact.pr)) quiet.add(note);
      } catch (error) {
        entry.updatedAt = at;
        notes.push(`${entry.id}: PR #${fact.number} merged, but ${cleanText(error.message).replace(/^.*cannot be done yet: /, '')}`);
      }
    }
    if (fact.type === 'flag') {
      if (entry.flag?.pr === fact.pr || entry.dismissed?.includes(fact.pr) || (fact.possible && entry.links.pr)) continue;
      entry.flag = { text: fact.text, pr: fact.pr, at };
      entry.updatedAt = at;
      notes.push(`${entry.id} ${entry.title}: ${fact.text}. ${fact.possible ? 'Check it in the Work tab; K dismisses it.' : 'Check it in the Work tab.'}`);
    }
    if (fact.type === 'release') {
      if (entry.release && entry.members.length && entry.members.every((member) => member.included?.version === entry.release.version)) continue;
      const before = workStatus(doc, entry);
      const members = new Map(entry.members.map((member) => [member.id, member]));
      const included = fact.included.filter((id) => members.has(id) && doc.entries.find((row) => row.id === id).state === 'done');
      const shipped = included.filter((id) => !members.get(id).included);
      const missed = fact.missing.join('; ');
      if (included.some((id) => members.get(id).included?.version !== fact.version)) recordRelease(doc, entry.id, { version: fact.version, evidence: fact.evidence, included }, at);
      const repeat = !missed || entry.checked === `${fact.version} ${missed}`;
      if (missed) entry.checked = `${fact.version} ${missed}`;
      const ready = before !== 'ready' && workStatus(doc, entry) === 'ready';
      if (!shipped.length && repeat && !ready) continue;
      entry.updatedAt = at;
      const parts = [shipped.length ? `${entry.package} ${fact.version} includes ${shipped.join(', ')}` : '', missed && !repeat ? `missing: ${missed}` : ''].filter(Boolean);
      notes.push(`${entry.id} ${entry.title}: ${[...parts, ...(ready ? ['ready to land'] : [])].join('; ')}.`);
    }
    if (fact.type === 'pinned' || fact.type === 'landed') {
      if (fact.type === 'pinned' && !(entry.release && compareVersions(fact.pin, entry.release.version) >= 0)) continue;
      if (workStatus(doc, entry) !== 'ready') continue;
      changeWork(doc, entry.id, { check: entry.steps.map((_step, index) => index + 1), state: 'done' }, at);
      notes.push(`${entry.id} ${entry.title} landed: ${fact.type === 'pinned' ? `${entry.downstream} ${fact.branch} pins ${entry.package} ${fact.pin}` : fact.how}. Marked done.`);
    }
  }
  return notes;
}

async function wakeWaiters(file, wake, notes, errors, decisions) {
  const { wakes, unblocked } = dueWakes(readWork(file));
  if (unblocked.length) {
    updateWork((doc) => { for (const row of unblocked) markWoken(doc, row.marks); }, file);
    decisions.push(...unblocked.map((row) => row.note));
  }
  for (const due of wakes) {
    let outcome;
    try { outcome = await wake(due.task, due.text); } catch (error) { errors.push(`waking ${due.task}: ${reason(error)}`); continue; }
    if (outcome === 'busy') continue;
    const ids = Object.keys(due.marks).join(', ');
    updateWork((doc) => {
      markWoken(doc, due.marks);
      if (outcome === 'gone') logFriction(doc, { kind: 'stale', task: due.task, text: `${ids} could resume, but task ${due.task} was not running` });
    }, file);
    notes.push(outcome === 'sent'
      ? `${ids} no longer wait on anything; resumed task ${due.task}.`
      : `${ids} no longer wait on anything, but task ${due.task} is not running, so nobody was resumed.`);
  }
}

async function wakeBatchOwners(file, wake, prs, notes, errors, decisions) {
  for (const due of batchWakes(readWork(file), prs)) {
    let outcome;
    try { outcome = await wake(due.task, due.text); } catch (error) { errors.push(`waking ${due.task}: ${reason(error)}`); continue; }
    if (outcome === 'busy') continue;
    updateWork((doc) => { doc.entries.find((row) => row.id === due.batch).woke = due.version; }, file);
    if (outcome === 'sent') notes.push(`${due.batch}: ${due.version} carries the whole batch; told ${due.task} to bump it downstream.`);
    else decisions.push(`${due.batch}: ${due.version} carries the whole batch, but ${due.task} is not running to do the bump.`);
  }
}

const CLEAN_WITHIN = 7 * 86_400_000;

// A closed fix whose task has no PR and no other open work, so nothing else will ever clean it up.
const finished = (doc, prs, now) => doc.entries.filter((fix) => fix.kind === 'fix' && isClosed(fix) && fix.links.task && !fix.cleanup
  && now - Date.parse(fix.updatedAt) < CLEAN_WITHIN && !fix.links.pr && !prs.some((row) => row.name === fix.links.task)
  && !doc.entries.some((other) => other.kind === 'fix' && !isClosed(other) && other.links.task === fix.links.task));

async function tidyGoals(file, organizer, notes, decisions, now) {
  const at = new Date(now).toISOString();
  const facts = organizer.facts();
  const routine = [];
  decisions.push(...updateWork((doc) => {
    // Routine notes about a goal's fixes belong in its changelog, not in a message to Justin.
    for (const note of notes.splice(0)) {
      const goal = goalOf(doc, /^(w\d+)\b/.exec(note)?.[1] ?? '');
      if (goal) logGoal(goal, note, at); else routine.push(note);
    }
    return organize(doc, facts, now);
  }, file).result);
  notes.push(...routine);
  for (const fix of finished(readWork(file), facts.prs, now)) {
    const outcome = await organizer.clean(fix.links.task);
    const record = outcome?.removed ? 'removed' : outcome?.kept ? `kept: ${outcome.kept}` : 'nothing to clean';
    updateWork((doc) => {
      const entry = doc.entries.find((row) => row.id === fix.id);
      entry.cleanup = record;
      const goal = goalOf(doc, fix.id);
      if (outcome?.removed && goal) logGoal(goal, `cleaned up ${fix.links.task}: ${outcome.removed}`, at);
    }, file);
    if (outcome?.removed && !goalOf(readWork(file), fix.id)) notes.push(`${fix.id} ${fix.title}: cleaned up ${fix.links.task}.`);
    if (outcome?.kept) decisions.push(`${fix.id} ${fix.title} is closed, but ${fix.links.task}'s checkout was kept: ${outcome.kept}.`);
  }
}

export async function beat({ file = workFile(), run = command, now = Date.now(), searched = new Map(), wake = undefined, organizer = undefined } = {}) {
  const at = new Date(now).toISOString();
  const errors = [];
  const notes = [];
  const fixFacts = await checkFixes(readWork(file), { run, now, searched, errors });
  // The PR watcher posts its own merge notice for PRs it tracks, so those notes go to goal changelogs but not to chat.
  const announced = new Set((organizer?.facts().prs ?? []).filter((row) => row.notification || row.cleanup === 'pending').map((row) => row.url));
  const quiet = new Set();
  if (fixFacts.length) notes.push(...updateWork((doc) => apply(doc, fixFacts, at, announced, quiet), file).result);
  const batchFacts = await checkBatches(readWork(file), { run, errors });
  if (batchFacts.length) notes.push(...updateWork((doc) => apply(doc, batchFacts, at), file).result);
  const decisions = [];
  if (wake) await wakeWaiters(file, wake, notes, errors, decisions);
  if (wake) await wakeBatchOwners(file, wake, organizer?.facts().prs, notes, errors, decisions);
  if (organizer) await tidyGoals(file, organizer, notes, decisions, now);
  const friction = frictionDue(readWork(file), now) && updateWork((doc) => frictionDue(doc, now), file).result;
  return { notes: notes.filter((note) => !quiet.has(note)), errors, friction, decisions };
}

export class WorkHeartbeat {
  constructor({ send, notify, run = command, file = workFile(), interval = 600_000, wake = undefined, review = undefined, organizer = undefined, decide = undefined }) {
    Object.assign(this, { send, notify, run, file, interval, wake, review, organizer, decide, searched: new Map(), reported: new Set() });
  }
  start() {
    this.timer = setInterval(() => { void this.tick(); }, this.interval);
    this.timer.unref();
    this.poke(5_000);
  }
  poke(delay = 2_000) {
    clearTimeout(this.soon);
    this.soon = setTimeout(() => { void this.tick(); }, delay);
    this.soon.unref();
  }
  async tick() {
    if (this.closed || this.running) return this.running;
    this.running = (async () => {
      try {
        const { notes, errors, friction, decisions } = await beat({ file: this.file, run: this.run, searched: this.searched, wake: this.wake, organizer: this.organizer });
        if (notes.length && !this.closed) this.send(notes);
        if (decisions.length && !this.closed) this.decide?.(decisions);
        if (friction && !this.closed) this.review?.(friction);
        for (const error of errors) {
          if (this.reported.has(error) || isConnectivityError(error)) continue;
          this.reported.add(error);
          this.notify(`Work heartbeat check failed: ${error}`);
        }
      } catch (error) {
        this.notify(`Work heartbeat: ${cleanText(error.message)}`);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.soon);
    await this.running;
  }
}
