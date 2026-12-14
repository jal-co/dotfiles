import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const rexDir = fileURLToPath(new URL('..', import.meta.url));
const git = (args, dir) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });

// The last commit that touched Rex, or undefined while Rex has uncommitted changes. A task editing dotfiles
// in place leaves half-written files, and reloading those would cost the coordinator its tools.
export function committedRevision(dir = rexDir) {
  try {
    if (git(['status', '--porcelain', '--', '.'], dir).trim()) return undefined;
    return git(['log', '-1', '--format=%H', '--', '.'], dir).trim() || undefined;
  } catch {
    return undefined;
  }
}

const SIGUSR2 = 12;

// Linux only: a process that predates the restart handler would be killed by SIGUSR2, so it is left alone.
export function catchesRestart(pid, read = (file) => readFileSync(file, 'utf8')) {
  try {
    const mask = /^SigCgt:\s*([0-9a-f]+)$/m.exec(read(`/proc/${pid}/status`))?.[1];
    return mask !== undefined && (BigInt(`0x${mask}`) & (1n << BigInt(SIGUSR2 - 1))) !== 0n;
  } catch {
    return false;
  }
}

// pgrep -f also matches shells whose command line merely mentions the script, so the script must be node's argument.
export function commandCenters({
  list = () => execFileSync('pgrep', ['-u', String(process.getuid()), '-f', 'rex/src/linear-tui\\.mjs'], { encoding: 'utf8' }),
  argv = (pid) => readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'),
} = {}) {
  let pids;
  try { pids = list().split('\n').map(Number).filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid); } catch { return []; }
  return pids.filter((pid) => {
    try {
      const [command, script] = argv(pid);
      return /(^|\/)node$/.test(command) && script.endsWith('/rex/src/linear-tui.mjs');
    } catch { return false; }
  });
}

export function restartCommandCenters({ pids = commandCenters(), caught = catchesRestart, signal = (pid) => process.kill(pid, 'SIGUSR2') } = {}) {
  const restarted = [];
  const old = [];
  for (const pid of pids) {
    if (!caught(pid)) { old.push(pid); continue; }
    try { signal(pid); restarted.push(pid); } catch {}
  }
  return { restarted, old };
}
