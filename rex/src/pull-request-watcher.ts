import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { checkoutForSession, cleanText, processBirth } from './tasks.ts';
import { REVIEW_VALIDATION, STANDING_PERMISSIONS } from './goals.ts';
import { lockOwnerGone, reclaimLock } from './worktrees.ts';

const execute = promisify(execFile);
const fields = 'url,state,mergedAt,headRefName,headRefOid,headRepository';
const FEEDBACK = 'author,baseRefName,reviews,comments,statusCheckRollup,mergeable,isDraft,reviewDecision';
const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];
const PASSED = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];

// A check run in progress has no conclusion and no state yet, so it does not count as passed.
// Deploy previews and review bots report checks too, but they test nothing.
const NOT_CI = /vercel|netlify|preview|deploy|coderabbit/i;
const ciChecks = (pr) => (pr.statusCheckRollup ?? []).filter((check) => !NOT_CI.test(`${check.name ?? check.context ?? ''} ${check.detailsUrl ?? check.targetUrl ?? ''}`));
const onDefault = (pr) => Boolean(pr.defaultBranch) && pr.baseRefName === pr.defaultBranch;

// CI often runs only for PRs into the default branch, so a PR stacked on another branch can show nothing but deploy checks.
export const checksPassed = (pr) => Boolean(pr.statusCheckRollup?.length) && pr.statusCheckRollup.every((check) => PASSED.includes(check.conclusion || check.state))
  && (ciChecks(pr).length > 0 || onDefault(pr));

export const ciNotRun = (pr) => (pr.state === 'OPEN' && !ciChecks(pr).length && pr.baseRefName && !onDefault(pr) ? `CI not run (stacked on ${pr.baseRefName})` : undefined);

export function stageOf(pr) {
  if (pr.state !== 'OPEN' || ![true, false].includes(pr.isDraft)) return undefined;
  if (pr.isDraft) return 'draft';
  return pr.reviewDecision === 'APPROVED' && pr.mergeable === 'MERGEABLE' && checksPassed(pr) ? 'merge' : 'review';
}

export const STAGE_TEXT = { draft: 'draft', review: 'ready for review', merge: 'ready to merge' };
// Deploy previews and issue linkbacks are not review feedback.
const SILENT = /^(?:vercel|linear|changeset-bot|netlify)(?:\[bot\])?$/;
const firstLine = (value) => cleanText(String(value ?? '').replace(/<!--[\s\S]*?-->|<[^>]*>/g, '').split('\n').map((line) => line.replace(/[*_`#>]|\[!\w+\]/g, '').trim()).find(Boolean) ?? '').slice(0, 200);
const CONNECTIVITY_ERROR = /error connecting to api\.github\.com|ENOTFOUND|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|EPIPE|\bEOF\b|connection reset|broken pipe|i\/o timeout|TLS handshake timeout|no such host|context deadline exceeded|socket hang up|network/i;
const RATE_LIMIT = /rate limit|HTTP 429|submitted too quickly|abuse detection/i;
const RATE_COOLDOWN = 15 * 60_000;
const errorText = (error) => `${error?.stderr ?? ''}\n${error?.message ?? error}`;

export function isConnectivityError(error) {
  return Boolean(error?.killed) || CONNECTIVITY_ERROR.test(errorText(error));
}

export function outageOf(error) {
  if (RATE_LIMIT.test(errorText(error))) return 'rate';
  if (isConnectivityError(error)) return 'network';
  return undefined;
}

export async function github(args, cwd, signal) {
  const { stdout } = await execute('gh', args, { cwd, signal, timeout: 20000, maxBuffer: 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  return JSON.parse(stdout);
}

export function prIdentity(url) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(url);
  assert.ok(match, 'Expected a canonical github.com pull request URL');
  return { repository: match[1], number: Number(match[2]) };
}

// What a PR's owner should hear about. The PR author's own reviews and comments are Justin's or his agents' replies.
export function feedbackItems(pr, { mergedBase } = {}) {
  const author = pr.author?.login;
  const items = [];
  for (const review of pr.reviews ?? []) {
    if (review.author?.login === author || SILENT.test(review.author?.login ?? '') || !review.id) continue;
    const said = firstLine(review.body);
    items.push({ key: `review:${review.id}`, text: `${review.author?.login ?? 'someone'} reviewed (${String(review.state ?? '').toLowerCase().replace('_', ' ')})${said ? `: ${said}` : ', with inline comments'}` });
  }
  for (const comment of pr.comments ?? []) {
    if (comment.author?.login === author || SILENT.test(comment.author?.login ?? '') || !comment.id) continue;
    items.push({ key: `comment:${comment.id}`, text: `${comment.author?.login ?? 'someone'} commented: ${firstLine(comment.body) || '(no text)'}` });
  }
  for (const check of pr.statusCheckRollup ?? []) {
    const name = check.name ?? check.context;
    if (name && FAILED.includes(check.conclusion ?? check.state)) items.push({ key: `ci:${pr.headRefOid}:${name}`, text: `check ${name} failed on ${String(pr.headRefOid).slice(0, 7)}` });
  }
  if (mergedBase) items.push({ key: `retarget:${pr.baseRefName}`, text: `its base ${pr.baseRefName} merged in ${mergedBase.url}, so it should target ${pr.defaultBranch ?? 'the default branch'} now` });
  if (pr.mergeable === 'CONFLICTING') items.push({ key: `conflict:${pr.headRefOid}`, text: `merge conflict with ${pr.baseRefName ?? 'its base branch'}` });
  else if (pr.isDraft && checksPassed(pr)) items.push({ key: `ready:${pr.headRefOid}`, text: `every check passed on ${String(pr.headRefOid).slice(0, 7)} and it is still a draft` });
  return items;
}

// Merge and readiness notices are deterministic, so Justin reads them as sent instead of through a model turn.
const mergedLine = (row) => `#${prIdentity(row.url).number} (${row.name}) merged: ${row.url}`;

export function feedbackMessage(row, pr, items) {
  const { repository, number } = prIdentity(row.url);
  return [
    `New feedback on your PR ${row.url}:`,
    ...items.map((item) => `- ${item.text}`),
    ...(items.some((item) => item.key.startsWith('retarget:')) ? [`Retarget it with \`gh pr edit ${number} -R ${repository} --base ${pr.defaultBranch ?? '<default branch>'}\`, merge origin/${pr.defaultBranch ?? '<default branch>'} into your branch and push; CI then runs on it.`] : []),
    ...(items.some((item) => item.key.startsWith('ready:')) ? [`If nothing else above needs a fix, mark it ready for review now with \`gh pr ready ${number} -R ${repository}\`; do not ask first.`] : []),
    `Read the details with gh: \`gh pr view ${number} -R ${repository} --comments\`, inline review comments with \`gh api repos/${repository}/pulls/${number}/comments\`, and \`gh pr checks ${number} -R ${repository}\`. ${items.some((item) => /^(review|comment):/.test(item.key)) ? REVIEW_VALIDATION : 'Fix what is valid.'}${pr.mergeable === 'CONFLICTING' ? ` For the conflict, merge origin/${pr.baseRefName ?? 'the base branch'} into your branch and resolve it.` : ''} ${STANDING_PERMISSIONS} Report briefly when done.`,
  ].join('\n');
}

export class PullRequestStore {
  constructor(root = process.env.REX_PR_ROOT ?? join(homedir(), '.rex', 'pull-requests')) { this.root = root; }
  key(origin, url) { return createHash('sha256').update(`${origin}\0${url}`).digest('hex'); }
  list(origin) {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root).filter((file) => file.endsWith('.json')).map((file) => {
      const row = JSON.parse(readFileSync(join(this.root, file), 'utf8'));
      assert.equal(row.version, 1);
      assert.ok(isAbsolute(row.origin) && isAbsolute(row.checkout));
      prIdentity(row.url);
      assert.equal(file, `${this.key(row.origin, row.url)}.json`);
      return row;
    }).filter((row) => row.origin === origin);
  }
  write(row) {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const file = join(this.root, `${this.key(row.origin, row.url)}.json`);
    const temporary = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(row, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  }
  sweepFile(origin) { return join(this.root, `${this.key(origin, 'watch')}.sweep`); }
  sweep(origin) {
    try { return JSON.parse(readFileSync(this.sweepFile(origin), 'utf8')); } catch { return {}; }
  }
  writeSweep(origin, value) {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const file = this.sweepFile(origin);
    const temporary = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  }
  async exclusive(origin, operation) {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const lock = join(this.root, `${this.key(origin, 'watch')}.lock`);
    const owner = join(lock, 'owner.json');
    const identity = JSON.stringify({ pid: process.pid, birth: processBirth(process.pid), origin });
    for (let attempt = 0; ; attempt++) {
      try { mkdirSync(lock, { mode: 0o700 }); break; } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      let holder;
      try { holder = JSON.parse(readFileSync(owner, 'utf8')); } catch {}
      if (!Number.isInteger(holder?.pid) || holder.pid <= 0) throw new Error(`PR watcher lock has no readable owner: ${lock}. Verify nothing holds it before removing it.`);
      if (!lockOwnerGone(holder)) return undefined;
      if (attempt) throw new Error(`PR watcher lock is still held by exited process ${holder.pid} after recovery: ${lock}.`);
      reclaimLock(lock, holder);
    }
    try {
      writeFileSync(owner, identity, { mode: 0o600, flag: 'wx' });
      return await operation();
    } finally {
      if (existsSync(owner)) unlinkSync(owner);
      rmdirSync(lock);
    }
  }
}

export class PullRequestWatcher {
  constructor({ store = new PullRequestStore(), origin, tasks, records, send, notify, query = github, interval = 300000, branchOf = () => undefined, autoClean, deliver }) {
    Object.assign(this, { store, origin, tasks, records, send, notify, query, interval, branchOf, autoClean, deliver });
    this.controller = new AbortController();
    this.closed = false;
    this.errors = new Set();
  }
  candidates() {
    const records = this.records();
    const unique = new Map();
    const preferred = (task) => [task.stopConfirmed ? 0 : 1, task.updatedAt ?? 0];
    const newer = (a, b) => { const [x, y] = [preferred(a), preferred(b)]; return x[0] - y[0] || x[1] - y[1]; };
    for (const task of this.tasks().filter((row) => row.originCwd === this.origin)) {
      const checkout = task.worktree
        ? records.find((row) => row.path === task.worktree && row.branch === task.branch && !row.removed)
        : checkoutForSession(records, task.sessionFile);
      if (!checkout) continue;
      const prior = unique.get(checkout.path);
      // A resumed task gets a new record on the same checkout; the live, newest one owns its PR.
      if (prior && newer(task, prior.task) <= 0) continue;
      // The branch a checkout is on now is the one its PR comes from, also after a rename.
      unique.set(checkout.path, { task: { ...task, branch: this.branchOf(checkout) ?? task.branch ?? checkout.branch }, checkout });
    }
    return [...unique.values()];
  }
  async lookup(candidate, url, names = new Map()) {
    const { task, checkout } = candidate;
    if (!names.has(checkout.repo)) names.set(checkout.repo, this.query(['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef'], checkout.repo, this.controller.signal));
    const repo = await names.get(checkout.repo);
    assert.match(repo.nameWithOwner, /^[\w.-]+\/[\w.-]+$/);
    let prs;
    if (url) {
      assert.equal(prIdentity(url).repository.toLowerCase(), repo.nameWithOwner.toLowerCase(), 'PR repository differs from task repository');
      prs = [await this.query(['pr', 'view', url, '--json', `${fields},${FEEDBACK}`], checkout.repo, this.controller.signal)];
    } else {
      prs = await this.query(['pr', 'list', '--repo', repo.nameWithOwner, '--head', task.branch, '--state', 'all', '--limit', '20', '--json', fields], checkout.repo, this.controller.signal);
    }
    const matching = prs.filter((pr) => pr.headRefName === task.branch && pr.headRepository?.nameWithOwner?.toLowerCase() === repo.nameWithOwner.toLowerCase());
    if (url) assert.equal(matching.length, 1, 'PR does not match the task branch and head repository');
    if (matching.length > 1) throw new Error(`Multiple PRs match ${task.branch}; use rex_pr_track with the intended URL.`);
    return matching[0] && { ...matching[0], defaultBranch: repo.defaultBranchRef?.name };
  }
  save(candidate, pr) {
    prIdentity(pr.url);
    assert.ok(['OPEN', 'CLOSED', 'MERGED'].includes(pr.state), 'Unknown GitHub PR state');
    assert.ok(pr.state !== 'MERGED' || pr.mergedAt, 'Merged PR has no merge timestamp');
    const previous = this.store.list(this.origin).find((row) => row.url === pr.url);
    if (previous) assert.equal(previous.checkout, candidate.checkout.path, 'PR already belongs to a different checkout');
    const row = { ...previous, version: 1, origin: this.origin, url: pr.url, taskId: candidate.task.id,
      name: candidate.task.name, checkout: candidate.checkout.path, repositoryPath: candidate.checkout.repo,
      branch: candidate.task.branch, state: pr.state, mergedAt: pr.mergedAt, head: pr.headRefOid,
      checkedAt: new Date().toISOString(), cleanup: previous?.cleanup ?? 'pending',
      // A discovery lookup does not read the review fields, so an open PR keeps its last known stage.
      stage: stageOf(pr) ?? (pr.state === 'OPEN' ? previous?.stage : undefined),
      ci: Array.isArray(pr.statusCheckRollup) ? ciNotRun(pr) : previous?.ci };
    // Rows saved before feedback routing existed start from a baseline instead of replaying old comments.
    if (!previous) row.feedback = { seen: [] };
    if (!this.closed) this.store.write(row);
    return row;
  }
  async track(taskId, url) {
    assert.ok(!this.closed, 'PR watcher has stopped');
    // Registrations queue behind each other: the coordinator often tracks several PRs in parallel tool calls.
    const run = async () => {
      if (this.pending) await this.pending;
      const row = await this.store.exclusive(this.origin, () => this.register(taskId, url));
      assert.ok(row, 'Another coordinator is checking PRs for this origin; try again in a minute');
      return row;
    };
    const registration = this.tracking ? this.tracking.then(run) : run();
    const tail = registration.catch(() => undefined);
    this.tracking = tail;
    void tail.then(() => { if (this.tracking === tail) this.tracking = undefined; });
    return registration;
  }
  async register(taskId, url) {
    const candidate = this.candidates().find(({ task }) => task.id === taskId || task.logicalId === taskId);
    assert.ok(candidate, 'Task has no matching retained managed checkout');
    const pr = await this.lookup(candidate, url);
    assert.ok(pr, 'No matching PR found');
    assert.ok(!this.closed, 'PR watcher stopped before registration completed');
    return this.save(candidate, pr);
  }
  async tick() {
    if (this.closed || this.pending || this.tracking) return this.pending;
    this.pending = this.store.exclusive(this.origin, async () => {
      const state = this.store.sweep(this.origin);
      const now = Date.now();
      if (now >= (state.dueAt ?? 0)) await this.sweep(state, now);
      if (this.closed) return;
      for (const row of this.store.list(this.origin)) {
        if (row.state !== 'MERGED' || row.cleanup !== 'pending') continue;
        // Cleanup deferred at merge time, often because the agent was still busy, is retried until it is safe.
        if (row.notification) {
          const cleaned = await Promise.resolve(this.autoClean?.(row)).catch(() => undefined);
          if (!cleaned || this.closed) continue;
          this.store.write({ ...row, cleanup: 'removed' });
          this.send({ customType: 'rex_pr_cleaned', display: true, content: `Cleaned up ${row.name} now that its merged PR ${row.url} is safe to remove: ${cleaned}` }, { triggerTurn: false });
          continue;
        }
        row.notification = 'pending';
        this.store.write(row);
        const cleaned = await Promise.resolve(this.autoClean?.(row)).catch(() => undefined);
        if (cleaned) {
          this.store.write({ ...row, cleanup: 'removed' });
          this.send({ customType: 'rex_pr_merged', display: true,
            content: `${mergedLine(row)}, and its task was cleaned up.`,
            details: { rexPullRequest: { origin: this.origin, url: row.url }, cleaned } },
          { triggerTurn: false });
          continue;
        }
        this.send({ customType: 'rex_pr_merged', display: true,
          content: `${mergedLine(row)}. Its checkout is cleaned up by itself once it is safe. Merge is not cleanup approval.`,
          details: { rexPullRequest: { origin: this.origin, url: row.url }, checkout: row.checkout } },
        { triggerTurn: false });
      }
    }).catch((error) => { if (!this.closed) this.notify(`PR watcher: ${String(error)}`); }).finally(() => { this.pending = undefined; });
    return this.pending;
  }
  async sweep(state, startedAt) {
    const names = new Map();
    const saved = this.store.list(this.origin);
    let answered = 0;
    let outage;
    for (const candidate of this.candidates()) {
      if (this.closed) return;
      const known = saved.filter((row) => row.checkout === candidate.checkout.path && row.branch === candidate.task.branch);
      try {
        if (!known.length) {
          const pr = await this.lookup(candidate, undefined, names);
          answered += 1;
          if (pr) this.save(candidate, pr);
        } else {
          for (const row of known.filter((row) => row.state !== 'MERGED' && row.cleanup === 'pending')) {
            const pr = await this.lookup(candidate, row.url, names);
            answered += 1;
            await this.route(this.save(candidate, pr), pr);
          }
        }
        this.errors.delete(candidate.task.id);
      } catch (error) {
        const kind = outageOf(error);
        if (kind) {
          outage = { kind, cwd: candidate.checkout.repo, reason: errorText(error).trim().split('\n')[0].slice(0, 160) };
          break;
        }
        if (!this.closed && !this.errors.has(candidate.task.id)) {
          this.errors.add(candidate.task.id);
          this.notify(`PR tracking for ${candidate.task.name} failed: ${String(error)}`);
        }
      }
    }
    if (this.closed) return;
    const next = { dueAt: startedAt + this.interval };
    if (outage) {
      next.outage = outage.kind;
      if (outage.kind === 'rate') next.dueAt = await this.rateReset(outage.cwd);
      if (this.closed) return;
      if (state.outage !== outage.kind) {
        this.notify(outage.kind === 'rate'
          ? `PR checks paused: the GitHub API rate limit is used up. Watches stay registered and checks resume at ${new Date(next.dueAt).toLocaleTimeString()}.`
          : `PR checks paused: GitHub could not be reached (${outage.reason}). Watches stay registered and checks retry every ${Math.round(this.interval / 60000)} minutes.`);
      }
    } else if (state.outage && !answered) {
      next.outage = state.outage;
    } else if (state.outage) {
      this.notify('PR checks resumed: GitHub is reachable again.');
    }
    this.store.writeSweep(this.origin, next);
  }
  async route(row, pr) {
    if (this.closed || !this.deliver || row.state !== 'OPEN' || !Array.isArray(pr.reviews)) return;
    const mergedBase = this.store.list(this.origin).find((other) => other.state === 'MERGED' && other.branch === pr.baseRefName && other.url !== row.url);
    const items = feedbackItems(pr, { mergedBase });
    const merge = row.stage === 'merge' ? `merge:${pr.headRefOid}` : undefined;
    const current = [...items.map((item) => item.key), ...(merge ? [merge] : [])];
    // Rows from before feedback routing start from a baseline; only the ready nudge is not old news.
    const seen = row.feedback ? [...row.feedback.seen] : items.filter((item) => !item.key.startsWith('ready:')).map((item) => item.key);
    const keep = (keys) => {
      const next = current.filter((key) => keys.includes(key));
      if (JSON.stringify(next) !== JSON.stringify(row.feedback?.seen)) this.store.write({ ...row, feedback: { seen: next } });
    };
    if (merge && !seen.includes(merge)) {
      const { number } = prIdentity(row.url);
      this.send({ customType: 'rex_pr_ready', display: true,
        content: `#${number} (${row.name}) is ready to merge: approved, mergeable and every check passed. ${row.url}` },
      { triggerTurn: false });
      seen.push(merge);
    }
    let fresh = items.filter((item) => !seen.includes(item.key));
    // The owner often resolves a conflict between the sweep's read and delivery, so the ping would be stale.
    if (fresh.some((item) => item.key.startsWith('conflict:'))) {
      const now = await this.query(['pr', 'view', row.url, '--json', 'mergeable'], row.checkout, this.controller.signal).catch(() => undefined);
      if (this.closed) return;
      if (now && now.mergeable !== 'CONFLICTING') {
        pr = { ...pr, mergeable: now.mergeable };
        fresh = fresh.filter((item) => !item.key.startsWith('conflict:'));
      }
    }
    if (!fresh.length) return keep(seen);
    const outcome = await this.deliver(row, feedbackMessage(row, pr, fresh));
    if (this.closed) return;
    if (outcome === 'busy') return keep(seen);
    keep(current);
    if (outcome === 'gone') {
      this.send({ customType: 'rex_pr_feedback', display: true,
        content: `New feedback on ${row.url} for ${row.name}, but its agent is not running, so nobody acted on it:\n${fresh.map((item) => `- ${item.text}`).join('\n')}\nTell Justin in one line.` },
      { triggerTurn: true, deliverAs: 'followUp' });
    }
  }
  async rateReset(cwd) {
    try {
      const { resources } = await this.query(['api', 'rate_limit'], cwd, this.controller.signal);
      const exhausted = [resources?.graphql, resources?.core].filter((row) => row?.remaining === 0 && row.reset * 1000 > Date.now());
      if (exhausted.length) return Math.max(...exhausted.map((row) => row.reset * 1000));
    } catch {}
    return Date.now() + RATE_COOLDOWN;
  }
  receipt(message) {
    const receipt = message.details?.rexPullRequest;
    if (message.customType !== 'rex_pr_merged' || receipt?.origin !== this.origin) return;
    const row = this.store.list(this.origin).find((entry) => entry.url === receipt.url);
    if (row && row.notification !== 'delivered') { row.notification = 'delivered'; this.store.write(row); }
  }
  retain(url) {
    const row = this.store.list(this.origin).find((entry) => entry.url === url);
    assert.ok(row, 'PR is not tracked');
    row.cleanup = 'retained'; this.store.write(row); return row;
  }
  markResidual(checkout, residual) {
    for (const row of this.store.list(this.origin)) {
      if (row.checkout !== checkout || !['pending', 'residual'].includes(row.cleanup)) continue;
      row.cleanup = 'residual'; row.residual = residual; this.store.write(row);
    }
  }
  reconcileCleanup(records) {
    for (const row of this.store.list(this.origin)) {
      if (records.some((record) => record.path === row.checkout && record.removed) && row.cleanup !== 'removed') {
        row.cleanup = 'removed'; this.store.write(row);
      }
    }
  }
  start() {
    const uncertain = this.store.list(this.origin).filter((row) => row.notification === 'pending' && row.cleanup === 'pending');
    if (uncertain.length === 1) this.notify(`Merge notification delivery is uncertain for ${uncertain[0].url}. Inspect /rex-prs; cleanup still needs approval.`);
    if (uncertain.length > 1) this.notify(`Merge notification delivery is uncertain for ${uncertain.length} merged PRs. They wait in the command center Inbox under "Merged, cleanup pending"; cleanup still needs approval.`);
    void this.cycle();
  }
  async cycle() {
    await this.tick();
    if (this.closed) return;
    const due = this.store.sweep(this.origin).dueAt ?? 0;
    const wait = due > Date.now() ? Math.min(due - Date.now(), this.interval) : this.interval;
    this.timer = setTimeout(() => { void this.cycle(); }, wait);
    this.timer.unref();
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.controller.abort();
    await Promise.allSettled([this.pending, this.tracking]);
  }
}
