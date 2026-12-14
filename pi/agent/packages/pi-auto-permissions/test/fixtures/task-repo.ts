import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function taskRepo(root: string) {
  const repo = join(root, "repo");
  const registry = join(root, ".rex", "registry");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["init", "--bare", "-b", "main", join(root, "origin.git")], { stdio: "pipe" });
  execFileSync("git", ["clone", join(root, "origin.git"), repo], { stdio: "pipe" });
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("commit", "--allow-empty", "-m", "init");
  git("push", "origin", "HEAD:main");
  git("checkout", "-b", "task/fix-retry");
  git("push", "-u", "origin", "task/fix-retry");
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(registry, "a.json"), JSON.stringify({ branch: "task/fix-retry", path: repo, manifest: { value: { name: "fix-retry", baseRef: "origin/main" } } }));
  return { repo, registry, git };
}
