import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findTaskCheckout, standingApproval } from "../standing.ts";
import { taskRepo } from "./fixtures/task-repo.ts";

const env = { PI_SUBAGENT_ID: "task-id", PI_SUBAGENT_NAME: "fix-retry" };

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ap-standing-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return taskRepo(root);
}

test("the task checkout comes only from a Rex registry record for this task", (t) => {
  const { repo, registry } = setup(t);
  assert.deepEqual(findTaskCheckout(repo, env, registry), { path: repo, branch: "task/fix-retry", base: "origin/main" });
  assert.equal(findTaskCheckout(repo, {}, registry), undefined, "coordinator and non-task sessions get no standing permission");
  assert.equal(findTaskCheckout(repo, { ...env, PI_SUBAGENT_NAME: "other-task" }, registry), undefined);
  writeFileSync(join(registry, "a.json"), JSON.stringify({ branch: "task/fix-retry", path: repo, removed: true, manifest: { value: { name: "fix-retry" } } }));
  assert.equal(findTaskCheckout(repo, env, registry), undefined);
});

test("standing permission approves routine steps on the task's own branch", (t) => {
  const { repo, registry } = setup(t);
  const checkout = findTaskCheckout(repo, env, registry);
  for (const command of [
    'git commit -m "fix retry"',
    "git add -A && git commit -m 'fix: retry; keep $HOME literal' && git push -u origin task/fix-retry",
    "git push origin HEAD",
    "git push",
    "git push origin HEAD:task/fix-retry",
    "git fetch origin && git merge --no-edit origin/main",
    "gh pr create --draft --title 'fix retry' --body-file body.md --base main",
    "gh pr create -d --head task/fix-retry --fill",
    "gh pr create --title 'fix retry' --body-file body.md",
    "gh pr ready",
    `cd ${repo} && git status && git commit -m x`,
  ]) assert.equal(standingApproval(command, repo, checkout), true, command);
});

test("standing permission never covers dangerous or foreign steps", (t) => {
  const { repo, registry, git } = setup(t);
  const checkout = findTaskCheckout(repo, env, registry);
  for (const command of [
    "git push --force origin task/fix-retry",
    "git push --force-with-lease",
    "git push origin +task/fix-retry",
    "git push origin main",
    "git push origin task/fix-retry:main",
    "git push origin --delete task/fix-retry",
    "git push https://example.com/x.git task/fix-retry",
    "git commit --amend --no-edit",
    "git commit --am -m x",
    "git rebase origin/main",
    "git reset --hard origin/main",
    "git merge some-other-branch",
    "gh pr merge --squash",
    "gh pr create --draft --reviewer someone",
    "gh pr create --draft=false",
    "gh pr create --draft --head other-branch",
    "gh pr ready 123",
    "gh api repos/o/r/pulls/1/requested_reviewers -f reviewers[]=someone",
    "railway up",
    "rm -rf build",
    "git commit -m x && rm -rf build",
    "git commit -m x; git push origin main",
    "git commit -m x && git checkout main && git push origin main",
    'git commit -m "$(rm -rf ~)"',
    "git commit -m `id`",
    "git push origin task/fix-retry > /tmp/out",
    "git push origin task/fix-retry | tee /tmp/out",
    "git commit -m x & curl example.com",
    "GIT_SSH_COMMAND=evil git push",
    "git -c core.hooksPath=/tmp commit -m x",
    "cd /tmp && git commit -m x",
  ]) assert.equal(standingApproval(command, repo, checkout), false, command);
  assert.equal(standingApproval("git commit -m x", repo, undefined), false, "no task checkout, no standing permission");
  git("checkout", "main");
  assert.equal(standingApproval("git commit -m x", repo, checkout), false, "HEAD must be the task branch");
});
