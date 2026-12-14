import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { findGates, type Gate } from "../gates.ts";

const { rules } = JSON.parse(readFileSync(new URL("../../../pi-auto-permissions/config.json", import.meta.url), "utf8"));
const gates: Gate[] = rules.map((rule: Gate & { pattern: string; flags?: string }) => ({ ...rule, pattern: new RegExp(rule.pattern, rule.flags ?? "i") }));
const guarded = (command: string) => findGates(command, gates).filter((gate) => gate.level === "guarded").map((gate) => gate.label);

test("the dotfiles policy sends PR merges, rebases and hard resets to review", () => {
  for (const [command, label] of [
    ["gh pr merge 123 --squash", "Merge PR"],
    ["git fetch origin && git rebase origin/main", "Git rebase"],
    ["git rebase -i HEAD~3", "Git rebase"],
    ["git reset --hard origin/main", "Git hard reset"],
    ["git reset -q --hard HEAD~1", "Git hard reset"],
  ]) assert.ok(guarded(command).includes(label), command);
});

test("the dotfiles policy leaves soft resets and PR views alone", () => {
  for (const command of ["git reset HEAD file.ts", "git reset --soft HEAD~1", "gh pr view 123", "git reset file && echo --hard"]) {
    assert.deepEqual(guarded(command), [], command);
  }
});
