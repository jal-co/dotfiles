import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { evaluateGate, hasUserSkip, isGatedCommand, selectSourceFiles, type Exec } from "./core.js";

const execWith = (env: NodeJS.ProcessEnv): Exec => async (command, args) => {
	try {
		const stdout = execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env });
		return { stdout, stderr: "", code: 0 };
	} catch (error) {
		const failure = error as { stdout?: string; stderr?: string; status?: number };
		return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", code: failure.status ?? 1 };
	}
};
const realExec = execWith(process.env);
const SLOP = "export function f(input: unknown): unknown {\n\treturn input as any as string;\n}\n";

function makeRepo(fileName: string, contents: string): string {
	const root = mkdtempSync(join(tmpdir(), "anti-slop-gate-"));
	execFileSync("git", ["-C", root, "init", "-q"]);
	execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root"]);
	writeFileSync(join(root, fileName), contents);
	execFileSync("git", ["-C", root, "add", "."]);
	execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "change"]);
	return root;
}

test("gated command detection", () => {
	assert.ok(isGatedCommand("gh pr create --title x"));
	assert.ok(isGatedCommand("cd /tmp && git push -u origin main"));
	assert.ok(isGatedCommand("git -C /repo push"));
	assert.ok(isGatedCommand("gh pr edit 12 --body-file=-"));
	assert.ok(!isGatedCommand("git status && gh pr view"));
	assert.ok(!isGatedCommand("echo push it || gh pr checkout 3"));
	assert.ok(hasUserSkip("ANTI_SLOP_SKIP=1 git push"));
});

test("source file selection filters languages and missing paths", () => {
	const root = mkdtempSync(join(tmpdir(), "anti-slop-select-"));
	writeFileSync(join(root, "a.ts"), "");
	writeFileSync(join(root, "b.md"), "");
	const picked = selectSourceFiles(root, "a.ts\nb.md\nmissing.tsx\n");
	assert.deepEqual(picked, [join(root, "a.ts")]);
});

test("evaluateGate blocks committed slop and passes clean code", async () => {
	const bad = makeRepo("bad.ts", "export function f(input: unknown): unknown {\n\treturn input as any as string;\n}\n");
	const badReason = await evaluateGate(realExec, bad, "git push -u origin main");
	assert.ok(badReason && badReason.includes("anti-slop"));
	assert.ok(badReason.includes("ANTI_SLOP_SKIP=1"));

	const clean = makeRepo("clean.ts", "export const answer: number = 42;\n");
	assert.equal(await evaluateGate(realExec, clean, "gh pr create --fill"), undefined);
});

test("merging the base in only checks lines the branch wrote, even before the merge is committed", async () => {
	const root = mkdtempSync(join(tmpdir(), "anti-slop-merge-"));
	const origin = join(root, "origin.git");
	const main = join(root, "main");
	const branch = join(root, "branch");
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
	execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
	execFileSync("git", ["clone", "-q", origin, main], { stdio: "pipe" });
	writeFileSync(join(main, "shared.ts"), "export const a = 1;\n\n\n\nexport const b = 2;\n");
	git(main, "add", ".");
	git(main, "commit", "-q", "-m", "base");
	git(main, "push", "-q", "origin", "main");
	execFileSync("git", ["clone", "-q", origin, branch], { stdio: "pipe" });
	git(branch, "checkout", "-q", "-b", "task");
	writeFileSync(join(branch, "shared.ts"), "export const a = 10;\n\n\n\nexport const b = 2;\n");
	git(branch, "commit", "-q", "-am", "branch change");
	writeFileSync(join(main, "shared.ts"), "export const a = 1;\n\n\n\nexport const b = 2;\nexport function f(input: unknown): unknown {\n\treturn input as any as string;\n}\n");
	git(main, "commit", "-q", "-am", "main's own slop");
	git(main, "push", "-q", "origin", "main");
	git(branch, "fetch", "-q", "origin");
	git(branch, "merge", "-q", "--no-commit", "origin/main");

	assert.equal(await evaluateGate(realExec, branch, "git commit --no-edit && git push"), undefined);
	git(branch, "commit", "-q", "--no-edit");
	assert.equal(await evaluateGate(realExec, branch, "git push"), undefined);

	appendFileSync(join(branch, "shared.ts"), "export function g(input: unknown): unknown {\n\treturn input as any as number;\n}\n");
	git(branch, "commit", "-q", "-am", "branch slop");
	const reason = await evaluateGate(realExec, branch, "git push");
	assert.ok(reason?.includes("shared.ts:9"), reason);
	assert.ok(!reason?.includes("shared.ts:7"), reason);
});

test("a stacked branch is measured against the base Rex recorded for its checkout", async () => {
	const root = mkdtempSync(join(tmpdir(), "anti-slop-stacked-"));
	const origin = join(root, "origin.git");
	const child = join(root, "child");
	const git = (...args: string[]) => execFileSync("git", ["-C", child, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
	execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
	execFileSync("git", ["clone", "-q", origin, child], { stdio: "pipe" });
	git("commit", "-q", "--allow-empty", "-m", "base");
	git("push", "-q", "origin", "main");
	git("checkout", "-q", "-b", "parent");
	writeFileSync(join(child, "parent.ts"), SLOP);
	git("add", ".");
	git("commit", "-q", "-m", "parent's slop");
	git("push", "-q", "origin", "parent");
	git("checkout", "-q", "-b", "child");
	writeFileSync(join(child, "child.ts"), "export const answer: number = 42;\n");
	git("add", ".");
	git("commit", "-q", "-m", "child change");

	const home = join(root, "home");
	mkdirSync(join(home, ".rex", "registry"), { recursive: true });
	const env = { ...process.env, HOME: home, PATH: `${dirname(execFileSync("which", ["node"], { encoding: "utf8" }).trim())}:${process.env.PATH}` };
	const withoutRecord = await evaluateGate(execWith(env), child, "git push");
	assert.ok(withoutRecord?.includes("parent.ts"), "without a recorded base, the parent's code counts as changed");

	writeFileSync(join(home, ".rex", "registry", "child.json"), JSON.stringify({ path: child, branch: "child", manifest: { value: { baseRef: "origin/parent" } } }));
	assert.equal(await evaluateGate(execWith(env), child, "git push"), undefined);
	appendFileSync(join(child, "child.ts"), SLOP);
	git("commit", "-q", "-am", "child slop");
	const reason = await evaluateGate(execWith(env), child, "git push");
	assert.ok(reason?.includes("child.ts") && !reason.includes("parent.ts"), reason);
});

test("evaluateGate stays out of the way", async () => {
	const bad = makeRepo("bad.ts", "export function f(input: unknown): unknown {\n\treturn input;\n}\n");
	assert.equal(await evaluateGate(realExec, bad, "git status"), undefined);
	assert.equal(await evaluateGate(realExec, bad, "ANTI_SLOP_SKIP=1 git push"), undefined);
	assert.equal(await evaluateGate(realExec, tmpdir(), "git push"), undefined);
});
