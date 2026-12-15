import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export const FOLLOW_UP_MARK = '[Follow-up: new work, not a request for your earlier report. Act on it, or decline it and say why.]';
const REPEATED = 'Your reply repeats your earlier report instead of answering the follow-up above. Act on the follow-up now, or decline it in one or two sentences that say why, then finish.';

const words = (text) => new Set(String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

// A rewording keeps almost every word of the old report; a real answer or a decline brings its own.
export function repeats(reply, report) {
  const said = words(reply);
  const before = words(report);
  if (said.size < 15 || !before.size) return false;
  let shared = 0;
  for (const word of said) if (before.has(word)) shared += 1;
  return shared / said.size >= 0.8;
}

const textOf = (message) => (Array.isArray(message?.content) ? message.content : []).filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n').trim();

// Prompt rules alone did not stop agents answering a turn-end follow-up with their previous report (friction f8, f10).
export function registerFollowUpGuard(pi: ExtensionAPI) {
  let report = '';
  let followUp = false;
  let worked = false;
  let reply = '';
  let nudged = false;
  // One nudge per follow-up, so an agent that repeats again is never stuck.
  const repeated = () => followUp && !nudged && !worked && repeats(reply, report);
  // The child's inbox poller marks every follow-up the coordinator delivers.
  const off = [
    pi.on('input', (event) => {
      if (event.text.startsWith(FOLLOW_UP_MARK)) { followUp = true; nudged = false; }
      return { action: 'continue' };
    }),
    pi.on('agent_start', () => { worked = false; reply = ''; }),
    pi.on('message_end', (event) => {
      if (event.message.role === 'assistant' && textOf(event.message)) reply = textOf(event.message);
    }),
    pi.on('tool_call', (event) => {
      if (event.toolName !== 'subagent_done') { worked = true; return undefined; }
      if (!repeated()) return undefined;
      nudged = true;
      return { block: true, reason: REPEATED };
    }),
    pi.on('agent_before_settle', (event) => {
      if (event.outcome !== 'completed' || !repeated()) return undefined;
      nudged = true;
      return { entries: [...event.entries, { type: 'custom_message', customType: 'rex_follow_up', content: REPEATED, display: false }], continue: true };
    }),
    pi.on('agent_settled', () => {
      if (reply) report = reply;
      followUp = false;
    }),
  ];
  return () => off.forEach((unsubscribe) => unsubscribe());
}
