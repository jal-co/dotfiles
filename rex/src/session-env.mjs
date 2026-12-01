import { execFileSync } from 'node:child_process';

// Rex preview.23 stopped setting REX_SESSION; its session is reached through REX_BLOCK.
export function ensureRexSession(env = process.env) {
  if (env.REX_SESSION || !env.REX_BLOCK) return;
  try {
    env.REX_SESSION = JSON.parse(execFileSync('rex', ['whoami', '--json'], { encoding: 'utf8', timeout: 5000 })).session_id ?? '';
  } catch {
    // Left unset: callers already treat a missing session as "not in a Rex terminal".
  }
}

ensureRexSession();
