import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encodePng } from "./ghost-diff.mjs";

const SCRIPT = fileURLToPath(new URL("./shots.mjs", import.meta.url));
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
const shots = (cwd, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: "utf8" });

function png(blockTop, flat = false) {
  const width = 40, height = 30;
  const rgb = new Uint8ClampedArray(width * height * 3).fill(255);
  if (!flat) for (let y = blockTop; y < blockTop + 5; y++) for (let x = 5; x < 20; x++) rgb.set([0, 0, 0], (y * width + x) * 3);
  return encodePng({ width, height, rgb });
}

// A repository with main and a task worktree on its own branch, the way Rex lays out a task.
function task() {
  const root = mkdtempSync(join(tmpdir(), "shots-test-"));
  const main = join(root, "repo");
  git(root, "init", "-q", "-b", "main", main);
  writeFileSync(join(main, "page.tsx"), "export const Page = () => <h1>Old</h1>;\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "base");
  const work = join(root, "task");
  git(main, "worktree", "add", "-q", "-b", "task", work, "main");
  const dir = shots(work, "dir").stdout.trim();
  return { root, main, work, dir };
}

function capture(dir, prefix, blockTop) {
  for (const theme of ["light", "dark"]) writeFileSync(join(dir, `${prefix}-${theme}.png`), png(blockTop));
  return ["light", "dark"].map((theme) => join(dir, `${prefix}-${theme}.png`));
}

function implement(work) {
  writeFileSync(join(work, "page.tsx"), "export const Page = () => <h1>New</h1>;\n");
  git(work, "commit", "-q", "-am", "change");
}

const where = ["--route", "/agents", "--state", "list with three agents", "--base", "main"];

test("the task folder lives in the checkout's Git directory, outside the working tree", () => {
  const { work, dir } = task();
  assert.match(dir, /\.git\/worktrees\/task\/pr-shots$/);
  assert.equal(git(work, "status", "--porcelain"), "");
});

test("a UI task with a baseline captured before the first edit passes the PR check", () => {
  const { work, dir } = task();
  const base = git(work, "rev-parse", "HEAD");
  assert.equal(shots(work, "record", "before", ...capture(dir, "before", 5), ...where).status, 0);
  implement(work);
  assert.equal(shots(work, "record", "after", ...capture(dir, "after", 15), ...where).status, 0);
  const result = shots(work, "check");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ready for the PR/);
  const record = JSON.parse(readFileSync(join(dir, "shots.json"), "utf8"));
  assert.deepEqual(record.shots.filter((shot) => shot.kind === "before").map((shot) => [shot.sha, shot.route, shot.theme, shot.reconstructed]), [
    [base, "/agents", "light", false],
    [base, "/agents", "dark", false],
  ]);
});

test("a missed baseline blocks with a clear way out, and the edited checkout is never accepted as before", () => {
  const { work, dir } = task();
  writeFileSync(join(work, "page.tsx"), "export const Page = () => <h1>Editing</h1>;\n");
  const dirty = shots(work, "record", "before", ...capture(dir, "before", 5), ...where);
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /uncommitted changes.*shots\.mjs reference/);
  git(work, "commit", "-q", "-am", "change");
  const committed = shots(work, "record", "before", ...capture(dir, "before", 5), ...where);
  assert.match(committed.stderr, /HEAD has commits that are not on main/);

  assert.match(shots(work, "check").stderr, /No shots recorded.*shots\.mjs reference/);
  shots(work, "record", "after", ...capture(dir, "after", 15), ...where);
  const result = shots(work, "check");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No before shot for \/agents, list with three agents, light/);
});

test("a blank capture, an unrelated route and a stray file outside the task folder are refused", () => {
  const { root, work, dir } = task();
  writeFileSync(join(dir, "before-light.png"), png(0, true));
  assert.match(shots(work, "record", "before", join(dir, "before-light.png"), ...where).stderr, /single flat colour/);
  writeFileSync(join(root, "loose-light.png"), png(5));
  assert.match(shots(work, "record", "before", join(root, "loose-light.png"), ...where).stderr, /Save shots directly in/);

  shots(work, "record", "before", ...capture(dir, "before", 5), "--route", "/settings", "--state", "default", "--base", "main");
  implement(work);
  shots(work, "record", "after", ...capture(dir, "after", 15), ...where);
  const result = shots(work, "check");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /before-light\.png has no after shot with the same route/);
});

test("an explicit waiver is recorded with Justin's words and lets after-only shots through", () => {
  const { work, dir } = task();
  implement(work);
  shots(work, "record", "after", ...capture(dir, "after", 15), ...where);
  assert.match(shots(work, "waive").stderr, /--reason is required/);
  assert.equal(shots(work, "waive", "--reason", "skip the before, the old page is gone").status, 0);
  const result = shots(work, "check");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /waived by Justin: "skip the before, the old page is gone"/);
});

test("new UI needs after shots only", () => {
  const { work, dir } = task();
  implement(work);
  shots(work, "record", "after", ...capture(dir, "after", 15), ...where, "--new");
  assert.equal(shots(work, "check").status, 0);
});

test("recovery builds a separate detached base checkout and leaves the task checkout untouched", () => {
  const { work, dir } = task();
  const base = git(work, "rev-parse", "HEAD");
  implement(work);
  writeFileSync(join(work, "page.tsx"), "export const Page = () => <h1>Newer, uncommitted</h1>;\n");
  git(work, "stash", "list");
  const state = () => [git(work, "rev-parse", "HEAD"), git(work, "branch", "--show-current"), git(work, "status", "--porcelain"), git(work, "stash", "list"), readFileSync(join(work, "page.tsx"), "utf8")];
  const before = state();

  const made = shots(work, "reference", "--base", "main");
  assert.equal(made.status, 0, made.stderr);
  const ref = made.stdout.trim();
  assert.equal(ref, `${work}-base`);
  assert.equal(git(ref, "rev-parse", "HEAD"), base);
  assert.equal(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: ref }).status, 1);
  assert.match(readFileSync(join(ref, "page.tsx"), "utf8"), /Old/);
  assert.equal(shots(work, "reference").stdout.trim(), ref, "a second call reuses it");
  assert.deepEqual(state(), before);

  assert.match(shots(work, "record", "before", ...capture(dir, "before", 5), ...where, "--from", work).stderr, /is the task checkout/);
  assert.equal(shots(work, "record", "before", ...capture(dir, "before", 5), ...where, "--from", ref).status, 0);
  git(work, "commit", "-q", "-am", "more");
  shots(work, "record", "after", ...capture(dir, "after", 15), ...where);
  const result = shots(work, "check");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`captured after the change began, from a clean base checkout at ${base.slice(0, 10)}`));
  assert.equal(git(work, "stash", "list"), "");
  assert.ok(existsSync(ref), "nothing cleans the base checkout up behind the coordinator's back");
});

test("an edited base checkout is not accepted as a baseline", () => {
  const { work, dir } = task();
  implement(work);
  const ref = shots(work, "reference", "--base", "main").stdout.trim();
  writeFileSync(join(ref, "page.tsx"), "export const Page = () => <h1>Tampered</h1>;\n");
  assert.match(shots(work, "record", "before", ...capture(dir, "before", 5), ...where, "--from", ref).stderr, /has uncommitted changes/);
  assert.match(shots(work, "reference").stderr, /left as it is/);
});
