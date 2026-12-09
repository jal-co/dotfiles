#!/usr/bin/env node
/**
 * Provenance for before-and-after UI shots. It keeps them in one task-owned
 * folder, refuses a before shot from a checkout that already has the change,
 * builds a read-only base checkout to recover a missed baseline, records an
 * explicit waiver, and checks the pairs before a PR.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { decodePng } from "./ghost-diff.mjs";

const RECORD = "shots.json";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitOk = (cwd, ...args) => {
  try {
    git(cwd, ...args);
    return true;
  } catch {
    return false;
  }
};
const toplevel = (cwd) => git(cwd, "rev-parse", "--show-toplevel");
const clean = (top) => git(top, "status", "--porcelain") === "";
const onBase = (top, rev, base) => gitOk(top, "merge-base", "--is-ancestor", rev, base);
const short = (sha) => sha.slice(0, 10);

// Inside the checkout's own Git directory: never committed, kept across sessions, removed with the checkout.
export function shotDir(cwd) {
  const top = toplevel(cwd);
  const dir = resolve(top, git(top, "rev-parse", "--git-path", "pr-shots"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

const load = (dir) => (existsSync(join(dir, RECORD)) ? JSON.parse(readFileSync(join(dir, RECORD), "utf8")) : { shots: [] });
const save = (dir, record) => writeFileSync(join(dir, RECORD), `${JSON.stringify(record, null, 2)}\n`);

function baseRef(top, record, flag) {
  if (flag) return flag;
  if (record.base) return record.base;
  try {
    return git(top, "symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  } catch {}
  for (const ref of ["origin/main", "origin/master"]) if (gitOk(top, "rev-parse", "--verify", "-q", ref)) return ref;
  throw new Error("No base branch found. Pass --base <ref>.");
}

const RECOVER = 'Run "shots.mjs reference", start the app from the checkout it prints, capture there, and record with --from <that path>.';

function referenceProblem(top, ref, base) {
  if (!existsSync(ref)) return `${ref} does not exist`;
  const refTop = toplevel(ref);
  if (refTop === top) return `${ref} is the task checkout, not a base checkout`;
  if (resolve(refTop, git(refTop, "rev-parse", "--git-common-dir")) !== resolve(top, git(top, "rev-parse", "--git-common-dir"))) {
    return `${ref} is a checkout of another repository`;
  }
  if (gitOk(refTop, "symbolic-ref", "-q", "HEAD")) return `${ref} is on a branch; a base checkout is detached`;
  if (!onBase(refTop, "HEAD", base)) return `${ref} is not at a commit on ${base}`;
  if (!clean(refTop)) return `${ref} has uncommitted changes`;
  return null;
}

function isBlank({ rgb }) {
  for (let i = 3; i < rgb.length; i++) if (rgb[i] !== rgb[i % 3]) return false;
  return true;
}

export function record(cwd, kind, files, { route, state, data, viewport = "1440x1000@2", theme, from, base, newUi = false } = {}) {
  if (kind !== "before" && kind !== "after") throw new Error('Record "before" or "after" shots');
  if (!files.length) throw new Error("Pass the PNG files to record");
  if (!route || !state) throw new Error("--route and --state are required so each before shot can be matched with its after shot");
  if (kind === "before" && newUi) throw new Error("--new applies to after shots of UI that did not exist before");
  if (kind === "after" && from) throw new Error("--from applies to before shots only");
  const top = toplevel(cwd);
  const dir = shotDir(top);
  const shots = load(dir);
  shots.base = baseRef(top, shots, base);

  let source = top;
  if (kind === "before" && from) {
    const problem = referenceProblem(top, resolve(cwd, from), shots.base);
    if (problem) throw new Error(`Not a usable base checkout: ${problem}.`);
    source = toplevel(resolve(cwd, from));
  } else if (kind === "before") {
    if (!onBase(top, "HEAD", shots.base)) throw new Error(`HEAD has commits that are not on ${shots.base}, so this checkout no longer shows the before state. ${RECOVER}`);
    if (!clean(top)) throw new Error(`This checkout has uncommitted changes, so it may not show the before state. ${RECOVER}`);
  }
  const sha = git(source, "rev-parse", "HEAD");
  const dirty = kind === "after" && !clean(top);

  const entries = files.map((file) => {
    const path = resolve(cwd, file);
    const name = relative(dir, path);
    if (name.startsWith("..") || name.includes("/")) throw new Error(`Save shots directly in ${dir} (shots.mjs dir), not ${path}`);
    const image = decodePng(readFileSync(path));
    if (isBlank(image)) throw new Error(`${name} is a single flat colour. Capture the page once it has rendered.`);
    const shotTheme = theme ?? /-(light|dark)\.png$/.exec(name)?.[1];
    if (!shotTheme) throw new Error(`Name ${name} with -light.png or -dark.png, or pass --theme`);
    return {
      kind, file: name, route, state, ...(data && { data }), viewport, theme: shotTheme,
      size: `${image.width}x${image.height}`, sha, capturedAt: new Date().toISOString(),
      ...(kind === "before" && { reconstructed: source !== top }),
      ...(source !== top && { source }),
      ...(dirty && { dirty }),
      ...(newUi && { new: true }),
    };
  });
  const replaced = new Set(entries.map((entry) => entry.file));
  shots.shots = [...shots.shots.filter((shot) => !replaced.has(shot.file)), ...entries];
  save(dir, shots);
  return entries;
}

export function reference(cwd, { base } = {}) {
  const top = toplevel(cwd);
  const dir = shotDir(top);
  const shots = load(dir);
  shots.base = baseRef(top, shots, base);
  save(dir, shots);
  const sha = git(top, "merge-base", "HEAD", shots.base);
  const path = `${top}-base`;
  if (existsSync(path)) {
    const problem = referenceProblem(top, path, shots.base);
    if (problem) throw new Error(`${path} already exists and is not usable: ${problem}. It was left as it is.`);
    const at = git(path, "rev-parse", "HEAD");
    if (at !== sha) throw new Error(`${path} is at ${short(at)}, not the merge base ${short(sha)}. It was left as it is.`);
    return path;
  }
  git(top, "worktree", "add", "--detach", path, sha);
  return path;
}

export function waive(cwd, reason) {
  if (!reason?.trim()) throw new Error("--reason is required: quote what Justin said");
  const dir = shotDir(cwd);
  const shots = load(dir);
  shots.waiver = { reason: reason.trim(), at: new Date().toISOString() };
  save(dir, shots);
}

const key = (shot) => [shot.route, shot.state, shot.data ?? "", shot.viewport, shot.theme].join("\u0000");
const describe = (shot) => `${shot.route}, ${shot.state}, ${shot.theme}`;

export function check(cwd, { base } = {}) {
  const top = toplevel(cwd);
  const dir = shotDir(top);
  const problems = [];
  const notes = [];
  if (!existsSync(join(dir, RECORD))) {
    return { problems: [`No shots recorded in ${dir}. A UI change needs before shots. ${RECOVER} Or ask Justin whether to waive them.`], notes };
  }
  const shots = load(dir);
  const ref = baseRef(top, shots, base);
  const head = git(top, "rev-parse", "HEAD");
  const before = shots.shots.filter((shot) => shot.kind === "before");
  const after = shots.shots.filter((shot) => shot.kind === "after");

  for (const shot of shots.shots) if (!existsSync(join(dir, shot.file))) problems.push(`${shot.file} is recorded but missing`);
  if (!after.length) problems.push("No after shots recorded");
  if (shots.waiver) notes.push(`Before shots waived by Justin: "${shots.waiver.reason}". Say so in the PR.`);

  for (const shot of after) {
    if (shot.new || shots.waiver) continue;
    if (!before.some((other) => key(other) === key(shot))) problems.push(`No before shot for ${describe(shot)} (${shot.file}). ${RECOVER}`);
  }
  for (const shot of before) {
    const pair = after.find((other) => key(other) === key(shot));
    if (!pair) problems.push(`${shot.file} has no after shot with the same route, state, theme and viewport`);
    else if (pair.size !== shot.size) problems.push(`${shot.file} is ${shot.size} but ${pair.file} is ${pair.size}; recapture with the same viewport and crop`);
    if (!onBase(top, shot.sha, ref)) problems.push(`${shot.file} was captured at ${short(shot.sha)}, which is not on ${ref}. A before shot shows the base, never branch work.`);
  }
  for (const shot of after) {
    if (shot.sha !== head || shot.dirty) notes.push(`${shot.file} was captured at ${short(shot.sha)}${shot.dirty ? " with uncommitted changes" : ""}; HEAD is ${short(head)}. Recapture if the UI changed since.`);
  }
  const rebuilt = [...new Set(before.filter((shot) => shot.reconstructed).map((shot) => short(shot.sha)))];
  if (rebuilt.length) notes.push(`Before shots were captured after the change began, from a clean base checkout at ${rebuilt.join(", ")}. Say so in the PR.`);
  return { problems, notes };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").at(-1))) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      route: { type: "string" }, state: { type: "string" }, data: { type: "string" }, viewport: { type: "string" },
      theme: { type: "string" }, from: { type: "string" }, base: { type: "string" }, new: { type: "boolean" }, reason: { type: "string" },
    },
  });
  const [command, ...rest] = positionals;
  try {
    if (command === "dir") console.log(shotDir(process.cwd()));
    else if (command === "record") {
      for (const entry of record(process.cwd(), rest[0], rest.slice(1), { ...values, newUi: values.new })) {
        console.log(`${entry.kind} ${entry.file}: ${entry.route}, ${entry.state}, ${entry.theme}, ${entry.size} at ${short(entry.sha)}${entry.reconstructed ? " (from the base checkout)" : ""}`);
      }
    } else if (command === "reference") {
      const path = reference(process.cwd(), values);
      console.log(path);
      console.error("Read-only base checkout. Do not edit or commit there. Rex cleanup does not know it: report its path, and stop any server you start in it.");
    } else if (command === "waive") waive(process.cwd(), values.reason);
    else if (command === "check") {
      const { problems, notes } = check(process.cwd(), values);
      for (const line of problems) console.error(`✗ ${line}`);
      for (const line of notes) console.log(`• ${line}`);
      if (problems.length) process.exit(1);
      console.log("✓ Shots are ready for the PR");
    } else {
      console.error("Usage: shots.mjs dir | record before|after <png>... --route <path> --state <text> [--data <text>] [--theme light|dark] [--viewport 1440x1000@2] [--from <base checkout>] [--new] | reference | waive --reason <text> | check   (all take --base <ref>)");
      process.exit(2);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
