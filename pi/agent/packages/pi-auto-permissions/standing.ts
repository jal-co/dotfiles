import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";

export interface TaskCheckout {
  path: string;
  branch: string;
  base?: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// Rex writes the registry when it places a task's checkout, so authorization never comes from transcript text.
export function findTaskCheckout(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  registry = join(homedir(), ".rex", "registry"),
): TaskCheckout | undefined {
  if (!env.PI_SUBAGENT_ID) return undefined;
  let top: string;
  let files: string[];
  try {
    top = realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]));
    files = readdirSync(registry).filter((name) => name.endsWith(".json"));
  } catch {
    return undefined;
  }
  for (const name of files) {
    try {
      const record = JSON.parse(readFileSync(join(registry, name), "utf8"));
      if (record.removed || !record.branch) continue;
      const task = record.manifest?.value?.name;
      const owned = (env.PI_SUBAGENT_SURFACE && record.surfaceId === env.PI_SUBAGENT_SURFACE)
        || (env.PI_SUBAGENT_NAME && task === env.PI_SUBAGENT_NAME);
      if (!owned || realpathSync(record.path) !== top) continue;
      return { path: top, branch: record.branch, base: record.manifest?.value?.baseRef };
    } catch {
      continue;
    }
  }
  return undefined;
}

// Splits a command into simple commands. Anything that could run hidden code or redirect output returns undefined.
function splitCommand(command: string): string[][] | undefined {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let quoted = false;
  let quote: "'" | '"' | undefined;
  const endWord = () => {
    if (word || quoted) words.push(word);
    word = "";
    quoted = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length) segments.push(words);
    words = [];
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word += char;
      continue;
    }
    if (char === "$" || char === "`") return undefined;
    if (char === "\\") {
      const next = command[++index];
      if (next === undefined) return undefined;
      if (next !== "\n") word += next;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = undefined;
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      quoted = true;
    } else if (char === " " || char === "\t") {
      endWord();
    } else if (char === ";" || char === "\n") {
      endSegment();
    } else if (char === "&" || char === "|") {
      if (command[index + 1] !== char) return undefined;
      index++;
      endSegment();
    } else if ("<>(){}#".includes(char)) {
      return undefined;
    } else {
      word += char;
    }
  }
  if (quote) return undefined;
  endSegment();
  return segments;
}

function pushesOwnBranch(args: string[], checkout: TaskCheckout, cwd: string): boolean {
  const positional: string[] = [];
  for (const arg of args) {
    if (["-u", "--set-upstream", "-q", "--quiet", "-v", "--verbose"].includes(arg)) continue;
    if (arg.startsWith("-")) return false;
    positional.push(arg);
  }
  const [remote, ...refspecs] = positional;
  if (remote !== undefined && remote !== "origin") return false;
  const own = new Set([checkout.branch, "HEAD", `HEAD:${checkout.branch}`, `${checkout.branch}:${checkout.branch}`, `HEAD:refs/heads/${checkout.branch}`]);
  if (refspecs.length) return refspecs.every((refspec) => own.has(refspec));
  try {
    let mode = "simple";
    try { mode = git(cwd, ["config", "--get", "push.default"]); } catch {}
    return mode !== "matching" && mode !== "nothing" && git(cwd, ["rev-parse", "--abbrev-ref", "@{push}"]) === `origin/${checkout.branch}`;
  } catch {
    return false;
  }
}

// Each allowed flag, and whether it takes a value.
const PR_CREATE_FLAGS = new Map([
  ["--draft", false], ["-d", false], ["--fill", false], ["--fill-first", false], ["--fill-verbose", false],
  ["--title", true], ["-t", true], ["--body", true], ["-b", true], ["--body-file", true], ["-F", true],
  ["--base", true], ["-B", true], ["--head", true], ["-H", true], ["--label", true], ["-l", true],
]);

function draftForOwnBranch(args: string[], branch: string): boolean {
  let draft = false;
  for (let index = 0; index < args.length; index++) {
    const [flag, inline] = args[index].startsWith("--") && args[index].includes("=")
      ? [args[index].slice(0, args[index].indexOf("=")), args[index].slice(args[index].indexOf("=") + 1)]
      : [args[index], undefined];
    if (!PR_CREATE_FLAGS.has(flag)) return false;
    if (!PR_CREATE_FLAGS.get(flag)) {
      if (inline !== undefined) return false;
      if (flag === "--draft" || flag === "-d") draft = true;
      continue;
    }
    const value = inline ?? args[++index];
    if (value === undefined) return false;
    if ((flag === "--head" || flag === "-H") && value !== branch) return false;
  }
  return draft;
}

function standingStep(words: string[], checkout: TaskCheckout, cwd: string): boolean {
  const [tool, sub, ...args] = words;
  if (tool === "git") {
    if (["add", "status", "diff", "log"].includes(sub)) return true;
    if (sub === "fetch") return args.every((arg) => !arg.includes(":") && !arg.startsWith("+"));
    if (sub === "commit") return !args.some((arg) => arg.startsWith("--am"));
    if (sub === "push") return pushesOwnBranch(args, checkout, cwd);
    if (sub === "merge") {
      const targets = args.filter((arg) => !["--no-edit", "--no-ff", "--ff"].includes(arg));
      return Boolean(checkout.base) && targets.length === 1 && targets[0] === checkout.base;
    }
    return false;
  }
  if (tool === "gh" && sub === "pr") {
    const [action, ...rest] = args;
    if (action === "ready") return rest.length === 0 || (rest.length === 1 && rest[0] === checkout.branch);
    return action === "create" && draftForOwnBranch(rest, checkout.branch);
  }
  return false;
}

// True only when every step of the command is covered by Justin's standing permission for this task's own branch.
export function standingApproval(command: string, cwd: string, checkout: TaskCheckout | undefined): boolean {
  if (!checkout) return false;
  const segments = splitCommand(command);
  if (!segments?.length) return false;
  let dir = cwd;
  for (const words of segments) {
    if (words[0] === "cd") {
      if (words.length !== 2) return false;
      const target = words[1].startsWith("~/") ? join(homedir(), words[1].slice(2)) : words[1];
      try { dir = realpathSync(resolve(dir, target)); } catch { return false; }
      if (!inside(checkout.path, dir)) return false;
      continue;
    }
    try {
      if (realpathSync(git(dir, ["rev-parse", "--show-toplevel"])) !== checkout.path) return false;
      if (git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]) !== checkout.branch) return false;
    } catch {
      return false;
    }
    if (!standingStep(words, checkout, dir)) return false;
  }
  return true;
}
