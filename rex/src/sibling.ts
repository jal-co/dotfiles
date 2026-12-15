import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { forwardRequest } from './requests.ts';
import { TaskStore } from './tasks.ts';

export function registerSibling(pi: ExtensionAPI, self: string, store = new TaskStore()) {
  pi.registerTool({
    name: 'rex_sibling', label: 'Sibling request',
    description: 'Reach a sibling task in your Rex goal without Justin. ask {to, request} delivers a mechanical request, such as "merge main into your branch" or "tell me when you pushed", to that task\'s agent; its reply comes back to you the same way. wait {pr} records that your work depends on that PR; you are resumed automatically when it merges, so stop there instead of polling. status shows the landing plan of your goal with the live state of each PR and what each fix waits on, such as a package batch and its member PRs; use it to name the real blocker. Judgment questions go to Justin with ask_user_question, not here.',
    promptSnippet: 'Ask a sibling task in your goal for something mechanical, or wait for a PR to land and be resumed automatically',
    // Plain JSON Schema, which is what TypeBox builds: task.ts imports this module outside Pi's loader too.
    parameters: {
      type: 'object', required: ['kind'],
      properties: {
        kind: { type: 'string', enum: ['ask', 'wait', 'status'] },
        to: { type: 'string', description: 'ask: the sibling task name, as in your brief or the goal' },
        request: { type: 'string', description: 'ask: what you need, in one or two sentences' },
        pr: { type: 'string', description: 'wait: canonical GitHub PR URL to wait for' },
      },
    },
    async execute(_id, params) {
      const own = store.read(self);
      if (!own) throw new Error('This task has no retained Rex record, so it has no goal or siblings. Do not use rex_sibling in this task.');
      const done = await forwardRequest({ origin: own.originCwd, action: 'sibling', params: { ...params, from: own.id } });
      if (!done.ok) throw new Error(done.text);
      return { content: [{ type: 'text', text: done.text }], details: done };
    },
  });
}
