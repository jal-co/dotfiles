import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RexSurfaceProvider, surfaceTarget } from './provider.ts';
import { latestCoordinatorSession } from './coordinator-session.mjs';
import { classify } from './recover.mjs';
import { cwdHolders, TaskStore } from './tasks.ts';
import { contained, discardCheckout, registeredWorktrees, RexWorktrees, uncommitted, withinHead } from './worktrees.ts';
import { PullRequestStore } from './pull-request-watcher.ts';
import { TaskHistory } from './history.ts';

function githubPulls(repo, branch) {
  return JSON.parse(execFileSync('gh', ['pr', 'list', '--head', branch, '--state', 'all', '--limit', '20', '--json', 'number,state,headRefOid'], {
    cwd: repo, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  }));
}

function closeRexTab(surface) {
  const provider = new RexSurfaceProvider();
  provider.sessions.add(surfaceTarget(surface).session);
  provider.closeTab(surface);
}

const firstLine = (error) => String(error?.stderr || error?.message || error).trim().split('\n')[0];

export async function tidy({
  apply = false, origin = join(homedir(), 'rex-coord'), root = join(homedir(), '.rex'), store = new TaskStore(),
  worktrees = new RexWorktrees(undefined, { root }), pulls = new PullRequestStore(), history = new TaskHistory(),
  coordinatorSession, pullsFor = githubPulls, holders = cwdHolders, closeTab = closeRexTab, classifyOptions, log = console.log,
} = {}) {
  const count = { retired: 0, removed: 0, kept: 0 };
  const keep = (what, why) => { count.kept += 1; log(`keep ${what}: ${why}`); };
  const done = (past, future, what, why) => log(`${apply ? past : `would ${future}`} ${what}: ${why}`);

  const gone = new Set();
  for (const row of classify(store.list(), origin, undefined, classifyOptions)) {
    const what = `task ${row.name}`;
    if (row.state !== 'crashed') { keep(what, row.state === 'stashed' ? 'stashed' : row.state === 'alive' ? `its agent is running (${row.reason})` : row.reason); continue; }
    const task = store.list().find((entry) => (entry.logicalId ?? entry.id) === row.id && entry.name === row.name && !entry.stopConfirmed);
    if (apply) {
      const retired = store.exclusive(task.id, () => {
        const current = store.read(task.id);
        if (classify([current], origin, undefined, classifyOptions)[0]?.state !== 'crashed') return false;
        Object.assign(current, { stopRequested: true, stopConfirmed: true, state: 'stopped', reason: `Retired by rex-tidy after confirmed agent exit: ${row.reason}`, updatedAt: Date.now() });
        delete current.failure;
        delete current.queued;
        store.write(current);
        return true;
      });
      if (!retired) { keep(what, 'it changed while being checked'); continue; }
      for (const checkout of worktrees.records()) {
        if (checkout.removed || checkout.path !== task.worktree || checkout.lease?.runId !== task.id) continue;
        checkout.lease = null;
        worktrees.save(checkout);
      }
      try { closeTab(task.surface); } catch (error) { log(`  its tab could not be closed: ${firstLine(error)}`); }
    }
    gone.add(task.id);
    count.retired += 1;
    done('retired', 'retire', what, `agent gone (${row.reason}); session, logs and checkout stay`);
  }

  const records = worktrees.records().filter((record) => !record.removed);
  const repositories = new Set(records.map((record) => record.repo));
  const bindings = join(root, 'repositories');
  for (const name of existsSync(bindings) ? readdirSync(bindings).filter((entry) => entry.endsWith('.json')) : []) {
    try { repositories.add(JSON.parse(readFileSync(join(bindings, name), 'utf8')).repo); } catch {}
  }
  const tasks = store.list();
  const seen = new Set();
  for (const repo of [...repositories].filter((entry) => entry && existsSync(join(entry, '.git'))).sort()) {
    let rows;
    try { rows = registeredWorktrees(repo); } catch (error) { keep(`checkouts of ${repo}`, `Git could not list them (${firstLine(error)})`); continue; }
    for (const row of rows.filter((entry) => entry.path !== repo && contained(worktrees.checkouts, entry.path)).sort((a, b) => a.path.localeCompare(b.path))) {
      seen.add(row.path);
      const what = relative(worktrees.checkouts, row.path);
      try {
        if (!existsSync(row.path)) { keep(what, 'gone from disk but still registered in Git; force cleanup in the Inbox forgets it'); continue; }
        if (row.locked) { keep(what, 'locked Git worktree'); continue; }
        if (!row.branch) { keep(what, 'detached HEAD, so no pull request can match it'); continue; }
        const users = tasks.filter((task) => task.worktree === row.path);
        const active = users.find((task) => !task.stopConfirmed && !task.completed && !gone.has(task.id));
        if (active) { keep(what, `task ${active.name} is still active`); continue; }
        const stashed = users.find((task) => task.stashed);
        if (stashed) { keep(what, `task ${stashed.name} is stashed`); continue; }
        const running = holders(row.path);
        if (running === null) { keep(what, 'the processes running in it cannot be listed'); continue; }
        if (running.length) { keep(what, `process ${running.join(', ')} runs in it`); continue; }
        const changes = uncommitted(row.path);
        if (changes.length) { keep(what, `${changes.length} uncommitted or untracked change${changes.length === 1 ? '' : 's'}`); continue; }
        let found;
        try { found = pullsFor(repo, row.branch); } catch (error) { keep(what, `GitHub could not be asked about ${row.branch} (${firstLine(error)})`); continue; }
        if (!found.length) { keep(what, `branch ${row.branch} has no pull request`); continue; }
        const merged = found.filter((pull) => pull.state === 'MERGED');
        if (!merged.length) { keep(what, `PR #${found[0].number} of ${row.branch} is ${found[0].state.toLowerCase()}, not merged`); continue; }
        const pull = merged.find((entry) => withinHead(row.path, entry.headRefOid));
        if (!pull) { keep(what, `it has commits that are not in merged PR #${merged[0].number}`); continue; }
        if (apply) {
          await worktrees.exclusive(async () => {
            const record = worktrees.records().find((entry) => !entry.removed && entry.path === row.path);
            history.archive({ checkout: record ?? { path: row.path, repo, branch: row.branch }, tasks, coordinatorSession, pullRequests: pulls.list(origin) });
            discardCheckout(repo, row.path, join(root, 'trash'));
            if (record) worktrees.save({ ...record, removed: true });
            for (const entry of pulls.list(origin)) if (entry.checkout === row.path && entry.cleanup !== 'removed') pulls.write({ ...entry, cleanup: 'removed' });
            if (record?.surfaceId) try { closeTab(record.surfaceId); } catch {}
          });
        }
        count.removed += 1;
        done('removed', 'remove', what, `PR #${pull.number} merged and the checkout is clean and fully in it; branch ${row.branch} and logs stay`);
      } catch (error) {
        keep(what, firstLine(error));
      }
    }
  }
  for (const record of records.filter((entry) => !seen.has(entry.path))) keep(relative(worktrees.checkouts, record.path), 'registered with Rex but no longer a Git worktree; force cleanup in the Inbox forgets it');
  log(`${count.retired} task${count.retired === 1 ? '' : 's'} ${apply ? 'retired' : 'to retire'}, ${count.removed} checkout${count.removed === 1 ? '' : 's'} ${apply ? 'removed' : 'to remove'}, ${count.kept} kept.${apply ? '' : ' Dry run: nothing changed. Run rex-tidy --apply to act.'}`);
  return count;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--apply')) {
    console.log('Usage: rex-tidy [--apply]\nRetires tasks whose agent is proven gone and removes checkouts whose pull request merged, when they are clean and fully in it.\nWithout --apply it only prints what it would do. Branches, commits and session logs always stay.');
    process.exit(args.includes('--help') ? 0 : 2);
  }
  const origin = join(homedir(), 'rex-coord');
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
  await tidy({ apply: args.includes('--apply'), origin, coordinatorSession: latestCoordinatorSession(origin, agentDir, new TaskStore().list().map((task) => task.sessionFile)) });
}
