import './session-env.mjs';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { readModules } from './module-config.ts';
import { registerFollowUpGuard } from './follow-up.ts';
import { registerSibling } from './sibling.ts';
import { registerTeardown } from './teardown.ts';
import { goalSessionFor, questionProblems, TASK_RULES } from './goals.ts';
import { logFriction, recordOpenedPr, updateWork } from './work.ts';
import { processBirth, processCommand, writeAgentIdentity } from './tasks.ts';

type Status = 'idle' | 'working' | 'blocked' | 'done' | 'error';
type BlockKind = 'question' | 'permission';

export const renamesSession = (command: string) => /\brex\b[^\n;&|]*\bsession\s+rename\b|\bsession\.set_label\b/.test(command);

declare global {
  var rexNativeStatusCleanup: (() => void) | undefined;
}

export default async function rexTask(pi: ExtensionAPI) {
  if (!process.env.REX_SESSION) return;
  globalThis.rexNativeStatusCleanup?.();
  let enabled = false;
  let current: Status = 'idle';
  let running = false;
  let blocked = false;
  let outcome: 'error' | 'aborted' | undefined;
  const questions = new Map<string, string>();
  const prompts: { kind: BlockKind; title: string }[] = [];
  const firstLine = (text: string | undefined) => (text ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? '';
  const questionsOf = (args) => {
    let list = args?.questions;
    if (!Array.isArray(list)) { try { list = JSON.parse(String(list)); } catch { list = []; } }
    return Array.isArray(list) ? list : [];
  };
  const asked = (args) => {
    const first = questionsOf(args)[0];
    return firstLine(String(first?.header || first?.question || ''));
  };
  // Every PR a task opens, in any repository, lands on its fix, so nobody has to ask Justin which PRs exist.
  const commands = new Map<string, string>();
  const recordPrs = (command: string | undefined, result) => {
    if (!process.env.PI_SUBAGENT_NAME || !/\bgh\s+pr\s+create\b/.test(command ?? '')) return;
    const output = (result?.content ?? []).map((part) => part.text ?? '').join('\n');
    for (const url of new Set(output.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*/g) ?? [])) {
      try { updateWork((doc) => recordOpenedPr(doc, process.env.PI_SUBAGENT_NAME, url)); } catch {}
    }
  };
  const judge = (args) => {
    if (!process.env.PI_SUBAGENT_ID) return;
    for (const question of questionsOf(args)) {
      const problems = questionProblems(question);
      if (!problems.length) continue;
      const task = process.env.PI_SUBAGENT_NAME;
      try {
        updateWork((doc) => logFriction(doc, { kind: 'interrupt', task, text: `Asked Justin a question that ${problems.join(' and ')}: ${firstLine(String(question.question ?? '')).slice(0, 300)}` }));
      } catch {}
    }
  };
  const emit = (state: Status, message: string, kind?: BlockKind) => {
    current = state;
    if (!enabled) return;
    let text = '';
    let bytes = 0;
    for (const character of message.replace(/[\p{Cc}\p{Cf}]/gu, ' ')) {
      bytes += Buffer.byteLength(character);
      if (bytes > 2048) break;
      text += character;
    }
    process.stdout.write(`\u001b]7501;id=rex-task:state=${state}:app=pi:msg=${Buffer.from(text).toString('base64')}${kind ? `:kind=${kind}` : ''}\u001b\\`);
  };
  const update = (message = 'Working') => {
    const prompt = prompts.at(-1);
    const kind = prompt?.kind ?? (blocked || questions.size ? 'question' : undefined);
    const waiting = prompt?.title || [...questions.values()].filter(Boolean).at(-1) || 'Waiting for user';
    if (kind) emit('blocked', blocked ? 'Needs coordinator help' : waiting, kind);
    else emit(running ? 'working' : 'idle', running ? message : 'Ready');
  };
  const offFollowUp = process.env.PI_SUBAGENT_ID ? registerFollowUpGuard(pi) : () => {};
  const unsubscribe = [
    pi.on('session_start', (_event, ctx) => {
      if (process.env.PI_SUBAGENT_ID) {
        const flags = readModules();
        if (flags.recovery || flags.overview) {
          const sessionFile = process.env.PI_SUBAGENT_SESSION;
          const surface = process.env.PI_SUBAGENT_SURFACE;
          assert.ok(surface?.startsWith(`${process.env.REX_SESSION}/`), 'Task surface does not match its Rex session');
          const policy = JSON.parse(readFileSync(`${sessionFile}.pi-herdr-subagent-policy.json`, 'utf8'));
          writeAgentIdentity({ version: 1, id: process.env.PI_SUBAGENT_ID, sessionFile, surface, pid: process.pid, birth: processBirth(process.pid), command: processCommand(process.pid), generationId: policy.generationId, policyHash: policy.policyHash });
        }
      }
      enabled = ctx.mode === 'tui';
      emit('idle', 'Ready');
    }),
    pi.on('tool_call', (event) => {
      if (!process.env.PI_SUBAGENT_ID || event.toolName !== 'bash' || !renamesSession(String(event.input?.command ?? ''))) return undefined;
      return { block: true, reason: 'Managed tasks share their repository Rex session; its label must not change. Name only your own tab: rex window rename -s "$REX_SESSION" <label>.' };
    }),
    pi.on('agent_start', () => {
      running = true; blocked = false; outcome = undefined;
      questions.clear(); prompts.length = 0;
      emit('working', 'Working');
    }),
    pi.on('tool_execution_start', (event) => {
      if (process.env.PI_SUBAGENT_ID && event.toolName === 'bash') commands.set(event.toolCallId, String(event.args?.command ?? ''));
      if (event.toolName === 'ask_user_question') {
        questions.set(event.toolCallId, asked(event.args));
        judge(event.args);
      }
      update(event.toolName);
    }),
    pi.on('tool_execution_end', (event) => {
      questions.delete(event.toolCallId);
      if (commands.has(event.toolCallId)) {
        if (!event.isError) recordPrs(commands.get(event.toolCallId), event.result);
        commands.delete(event.toolCallId);
      }
      if (event.toolName === 'caller_ping' && !event.isError) blocked = true;
      update(event.toolName);
    }),
    pi.on('ui_prompt_start', (event) => {
      prompts.push({ kind: event.kind === 'confirm' ? 'permission' : 'question', title: firstLine(event.title) });
      update();
    }),
    pi.on('ui_prompt_end', (event) => {
      const kind = event.kind === 'confirm' ? 'permission' : 'question';
      const index = prompts.map((prompt) => prompt.kind).lastIndexOf(kind);
      if (index !== -1) prompts.splice(index, 1);
      update();
    }),
    pi.on('message_end', (event) => {
      if (event.message.role !== 'assistant') return;
      const reason = event.message.stopReason;
      outcome = reason === 'error' || reason === 'aborted' ? reason : undefined;
    }),
    pi.on('agent_settled', (event) => {
      running = false;
      if (event.aborted || outcome === 'aborted') emit('idle', 'Interrupted');
      else if (outcome === 'error') emit('error', 'Task failed; inspect the session');
      else if (blocked || questions.size || prompts.length) update();
      else emit('done', 'Task finished');
    }),
    pi.on('session_shutdown', () => close()),
  ];
  const close = () => {
    if (enabled && current !== 'done' && current !== 'error') {
      process.stdout.write('\u001b]7501;state=clear:id=rex-task\u001b\\');
    }
    enabled = false;
    unsubscribe.forEach((off) => off());
    offFollowUp();
    if (globalThis.rexNativeStatusCleanup === close) globalThis.rexNativeStatusCleanup = undefined;
  };
  globalThis.rexNativeStatusCleanup = close;
  if (process.env.PI_SUBAGENT_ID) {
    registerSibling(pi, process.env.PI_SUBAGENT_ID);
    registerTeardown(pi, process.env.PI_SUBAGENT_ID);
    pi.on('before_agent_start', (event) => {
      if (event.systemPromptOptions?.sections) event.systemPromptOptions.sections.rex_task = TASK_RULES;
      // Checked every turn, because the coordinator can add a running task's fix to a goal.
      const active = pi.getActiveTools().filter((name) => name !== 'rex_sibling');
      pi.setActiveTools(goalSessionFor(process.env.PI_SUBAGENT_NAME ?? '') ? [...active, 'rex_sibling'] : active);
    });
  }
}

