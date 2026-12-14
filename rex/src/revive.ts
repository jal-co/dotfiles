// Brings back the owner of an open PR that got feedback while its agent was not running, so the feedback is acted on.
// A crashed agent is resumed in place; a stopped one cannot be, so a new agent of the same name starts in the
// existing checkout. It launches without a worktree, because reusing a checkout through one refuses while a dev
// server still runs in it.
export async function reviveOwner({ row, message, records, probe, resume, launch, queue, exists }) {
  const latest = records.filter((record) => record.name === row.name).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
  if (!latest) return { ok: false, text: `no task record named ${row.name}` };
  if (latest.stashed) return { ok: false, text: `${row.name} is stashed, so it was left alone` };
  if (!latest.stopConfirmed) {
    if (probe(latest) !== 'crashed') return { ok: false, text: `${row.name}'s agent could not be confirmed stopped` };
    const resumed = await resume(latest);
    if (!resumed.ok) return { ok: false, text: `resuming ${row.name} failed: ${resumed.text}` };
    queue(row.name, message);
    return { ok: true, text: `resumed ${row.name}; the feedback is delivered once it is idle` };
  }
  if (!exists(row.checkout)) return { ok: false, text: `${row.name}'s checkout ${row.checkout} is gone` };
  const brief = [
    `You are ${row.name}, picking up PR ${row.url} again because new feedback arrived after your earlier agent stopped.`,
    `Work in ${row.checkout} on branch ${row.branch}; do not create another checkout or branch. Your earlier conversation is ${latest.sessionFile}; read what you need from it.`,
    message,
    'Ask Justin questions and decisions in this session with ask_user_question and wait for his answer. Use caller_ping only when the coordinator must act.',
    'Every URL or path in your replies must open from Justin\'s Mac: a tailnet URL from portless run --tailscale first, otherwise run rex-remote forward --ports <ports> yourself and give the localhost URL, and GitHub links for code.',
  ].join('\n\n');
  const launched = await launch({ name: row.name, task: brief, cwd: row.checkout });
  return launched.ok ? { ok: true, text: `relaunched ${row.name} in ${row.checkout} with the feedback` } : { ok: false, text: `relaunching ${row.name} failed: ${launched.text}` };
}
