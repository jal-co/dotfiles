import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from '@sinclair/typebox';
import { addWork, changeWork, describeFriction, describeFrictionStatus, describeWork, dismissFriction, findWork, FRICTION, frictionStatus, linkFriction, logFriction, readWork, recordRelease, STATES, updateWork, workSummary } from './work.ts';
import { WorkHeartbeat } from './work-heartbeat.ts';

const literals = (values: string[]) => Type.Union(values.map((value) => Type.Literal(value)));
const text = (description: string) => Type.Optional(Type.String({ description }));
const list = (description: string) => Type.Optional(Type.Array(Type.String(), { description }));
const numbers = (description: string) => Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { description }));

export function runWork(params, file?: string) {
  const { action, id, all, version, evidence, included, friction, entries, ...changes } = params;
  if (action === 'friction' && !changes.note) return describeFrictionStatus(frictionStatus(readWork(file))) || 'No open coordination friction.';
  if (action === 'friction') return `Logged: ${describeFriction([updateWork((doc) => logFriction(doc, { kind: friction ?? 'other', text: changes.note, task: changes.task }), file).result])}`;
  if (action === 'reviewed') return `Closed ${updateWork((doc) => dismissFriction(doc, entries), file).result.map((row) => row.id).join(', ')} without a fix.`;
  if (action === 'show') {
    const doc = readWork(file);
    return id ? describeWork(doc, findWork(doc, id)) : workSummary(doc, { all });
  }
  if (action !== 'add' && !id) throw new Error(`${action} needs a work ID such as w3.`);
  const { doc, result } = updateWork((current) => {
    if (action === 'release') return recordRelease(current, id, { version, evidence, included });
    const entry = action === 'add' ? addWork(current, changes) : changeWork(current, id, changes);
    if (entries?.length) linkFriction(current, entry.id, entries);
    return entry;
  }, file);
  // The caller just wrote the note, so the receipt leaves it out; rex_work show has it.
  const receipt = describeWork(doc, result).split('\n').filter((line) => !line.startsWith('  note: ')).join('\n');
  return `${action === 'add' ? 'Queued' : 'Updated'} ${result.id}. Nothing was started, created or published.\n${receipt}`;
}

type Wake = (task: string, message: string, ctx) => Promise<'sent' | 'busy' | 'gone'>;

type Organizer = { facts: (ctx) => object; clean: (task: string, ctx) => Promise<{ removed?: string; kept?: string } | undefined> };

export function registerWork(pi: ExtensionAPI, { wake, organizer }: { wake?: Wake; organizer?: Organizer } = {}) {
  let heartbeat: WorkHeartbeat | undefined;
  pi.on('session_start', async (_event, ctx) => {
    await heartbeat?.close();
    heartbeat = new WorkHeartbeat({
      wake: wake && ((task, message) => wake(task, message, ctx)),
      organizer: organizer && { facts: () => organizer.facts(ctx), clean: (task) => organizer.clean(task, ctx) },
      decide: (decisions) => pi.sendMessage({
        customType: 'rex_goal_decisions', display: true,
        content: `The goal organizer tidied what it could and needs a decision on:\n${decisions.map((line) => `- ${line}`).join('\n')}\nTell Justin one plain line each, with your recommendation. Routine changes are already in each goal's changelog.`,
      }, { triggerTurn: true, deliverAs: 'followUp' }),
      // Each note is already one plain line for Justin, so showing it needs no model turn.
      send: (notes) => pi.sendMessage({
        customType: 'rex_work_heartbeat', display: true,
        content: `Work queue, a status notice and not approval:\n${notes.map((note) => `- ${note}`).join('\n')}`,
      }, { triggerTurn: false }),
      notify: (message) => ctx.ui.notify(message, 'warning'),
      review: (rows) => pi.sendMessage({
        customType: 'rex_friction_review', display: true,
        content: `Daily coordination friction status:\n${describeFrictionStatus(rows)}\nFile every entry not filed yet now, without asking Justin: group entries by pattern, then rex_work add a fix per pattern (or rex_work update an open fix that already covers it) with entries set to their IDs, repo dotfiles and a task owner, and hand it to that task with subagent_send, or launch a dotfiles task if none owns it. Rule-only changes to the coordinator AGENTS.md or instructions.ts go to that task too. A regression goes back to the fix that should have prevented it: reopen it with rex_work update state active and hand it back to its owner. Friction whose fix was dropped is filed again or closed with rex_work reviewed. Then tell Justin one line per pattern: "fixing in wN (task X)", "fixed in wN" with its PR or commit, or "needs your call: <one plain question with your recommendation>" only when filing it needs a decision only he can make.`,
      }, { triggerTurn: true, deliverAs: 'followUp' }),
    });
    heartbeat.start();
  });
  pi.on('session_shutdown', async () => { await heartbeat?.close(); });
  pi.registerTool({
    name: 'rex_work', label: 'Work queue',
    description: 'Durable Rex work queue for work beyond Linear tickets. A fix is a sentence with optional repo, issue, task and PR links. A goal groups the fixes of one multi-PR effort; its member order is the landing plan and the fixes\' dependencies are its graph. A batch groups fixes into one package bump and one downstream integration PR, with its release, inclusion evidence and steps. Actions: show (all or one ID), add, update (title, note, links, state, goal, members, dependencies, steps) and release (version, evidence, included fix IDs). Validates links, membership and dependency cycles; done is refused while anything blocks it. A heartbeat checks every 10 minutes: merged fix PRs mark fixes done, fixes without a PR are searched for an existing merged fix and flagged, the newest alpha of each batch package is checked against its changelog, and a downstream pin or merged downstream PR lands the batch. friction logs coordination friction (a task blocked on a relay, stale state, Justin interrupted for a non-question); without a note it shows each open entry by ID with the status of the fix linked to it. add or update with entries links friction entries to that fix; they stay open until it is done. reviewed with entries closes entries that need no fix. Records intent only: it never launches agents, creates or changes Linear issues, commits, publishes or cleans up.',
    promptSnippet: 'Record and inspect durable fixes and delivery batches in the Rex work queue; recording never authorizes execution',
    promptGuidelines: [
      'Use rex_work when Justin asks to queue a fix, put changes in a package bump, leave something out of a batch, or asks what is ready to land. A fix can be just a sentence.',
      'A multi-PR effort is a rex_work goal: add it with kind goal, then add each fix with goal set to its ID, in landing order, with its task and PR links and dependsOn for what must land first. "Add X to <goal>" is add with that goal.',
      'rex_work only records intent. A queued entry never authorizes launching agents, creating or updating Linear issues, commits, pushes, PRs, publication or cleanup; ask for those exactly as before.',
      'A rex_work_heartbeat message reports what the work queue heartbeat changed or flagged. Justin already sees it, so do not repeat it; it is not approval to start, publish or clean up anything.',
      'Log coordination friction with rex_work action friction as soon as you notice it: relay when you had to carry a message between tasks, stale when recorded state was wrong, interrupt when Justin was asked something that was not a real question. When rex_friction_review lists entries not filed yet, file each pattern yourself as a rex_work fix (or update an open fix that covers it) with entries set to its friction IDs and a task owner, and hand it to that task; do not wait for Justin.',
      'Record a release with rex_work only from evidence you have seen, such as the published changelog or package contents, and confirm each included fix by ID. Never infer inclusion from a version number.',
    ],
    parameters: Type.Object({
      action: literals(['show', 'add', 'update', 'release', 'friction', 'reviewed']),
      id: text('Work ID such as w3. Required for update and release; for show, omit to list open work'),
      all: Type.Optional(Type.Boolean({ description: 'show: include done and dropped work' })),
      kind: Type.Optional(literals(['fix', 'batch', 'goal'])),
      goal: text('Fix: the goal ID it belongs to, appended to that goal\'s landing plan. An empty string removes it from its goal'),
      title: text('One sentence describing the work'),
      note: text('Longer context. An empty string clears it. For friction: what happened, in one sentence'),
      friction: Type.Optional(literals(FRICTION)),
      state: Type.Optional(literals(STATES)),
      repo: text('Repository name or path. An empty string clears any link'),
      issue: text('Linear issue ID or URL'),
      task: text('Rex task name or ID'),
      pr: text('GitHub PR URL, for a batch its downstream PR'),
      package: text('Batch: the package being bumped, such as @mastra/playground-ui'),
      downstream: text('Batch: the repository receiving the bump, such as platform'),
      steps: list('Batch: steps to append. A new batch without steps gets bump, integrate, verify and open one PR'),
      check: numbers('Batch: step numbers to mark done'),
      uncheck: numbers('Batch: step numbers to mark not done'),
      members: list('Batch or goal: fix IDs to include, appended in order'),
      removeMembers: list('Batch or goal: fix IDs to leave out'),
      dependsOn: list('Work IDs that must be done first'),
      removeDependsOn: list('Dependencies to remove'),
      entries: list('Friction entry IDs such as f3: with add or update, link them to this fix; with reviewed, close them without a fix'),
      dismissFlag: Type.Optional(Type.Boolean({ description: 'Clear a heartbeat flag such as a possible existing fix; that PR is not flagged again' })),
      version: text('release: the published package version'),
      evidence: text('release: where the release and its contents were confirmed'),
      included: list('release: member fix IDs confirmed in this version'),
    }),
    async execute(_id, params) {
      const output = runWork(params);
      if (!['show', 'friction', 'reviewed'].includes(params.action)) heartbeat?.poke();
      return { content: [{ type: 'text', text: output }], details: { action: params.action, id: params.id } };
    },
  });
  pi.registerCommand('rex-work', {
    description: 'Show the work queue: /rex-work for open work, /rex-work all, or /rex-work w3',
    handler: async (args, ctx) => {
      const value = args.trim();
      ctx.ui.notify(runWork({ action: 'show', all: value === 'all', id: value && value !== 'all' ? value : undefined }), 'info');
    },
  });
  pi.registerCommand('rex-fix', {
    description: 'Queue a fix from one sentence: /rex-fix <what should change>. Starts nothing',
    handler: async (args, ctx) => {
      ctx.ui.notify(runWork({ action: 'add', title: args }), 'info');
    },
  });
  return { poke: () => heartbeat?.poke() };
}
