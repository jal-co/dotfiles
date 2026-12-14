# pi-rex-agents

A Rex-native fork of [pi-herdr-agents](https://github.com/giuseppecrj/pi-herdr-agents), based on version **3.3.1**, with Justin's existing Rex session, recovery and worktree integration. This is a fork, not a clean-room implementation. The upstream MIT license and source attribution are retained in [`host/LICENSE`](host/LICENSE) and [`host/PROVENANCE.md`](host/PROVENANCE.md).

The local Pi package owns its host source under `host/`; it does not import or patch the installed `pi-herdr-agents` package, and no settings file registers that package. Its files stay in `~/.pi/agent/npm`, but Pi loads none of its extensions or skills. `pi-herdr-pstack` is no longer installed.

`pinned` starts or finds the coordinator in Rex. New sessions are named **Command**, with the coordinator in one tab and the command center in another. The launcher finds a running coordinator by its process and directory, even after a label change. It renames only a session still called `pinned`, the old default, to `Command`. It never steals focus or starts a second writer when inspection is uncertain.

The Herdr setup was removed; the pre-migration snapshot is commit `efdcf6f`.

## Pin sessions

Select a session, open Rex's command palette and choose **Pin Session**. Use **Unpin Session** to allow normal reordering again. Multiple pins stay in the order they were pinned. There is no new keybinding, renamed label or custom sidebar section.

Pins live in `~/.rex/session-pins.json`, outside Git. They use session IDs, so destroying and recreating a session requires pinning it again. Unpinning leaves the session where it is unless another pin needs to move above it.

A headless LaunchAgent, `com.jalco.rex-session-pins`, listens for session creation, destruction and movement. It restores the pinned group after a drag without polling or opening a terminal. It does not create, close, select or rename sessions. launchd reconnects it after the Rex server restarts; it never starts Rex itself.

`mise dot apply` links the native Lua config and LaunchAgent. On another Mac, load them once after applying the links:

```sh
rex config check
rex config reload
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.jalco.rex-session-pins.plist"
```

The service starts at subsequent logins. It uses the existing mise Node shim and logs to `~/.rex/session-pins.log`. After changing the watcher implementation, restart only that service with `launchctl kickstart -k "gui/$(id -u)/com.jalco.rex-session-pins"`. To disable enforcement, use `launchctl bootout "gui/$(id -u)/com.jalco.rex-session-pins"`; this does not close any Rex session.

A corrupt pin file is reported rather than overwritten. An interrupted pin edit can leave `session-pins.json.lock/owner.json`; check its recorded PID before arranging manual recovery.

## Configuration

| File | Purpose |
| --- | --- |
| `coordinator/AGENTS.md` | Dispatch, follow-up, ownership and cleanup rules |
| `package.json` | Local `pi-rex-agents` package manifest |
| `coordinator/settings.json` | Loads this package in the coordinator |
| `host/` | Package-owned agent host |
| `src/pull-request-watcher.ts`, `src/pull-requests.ts` | Durable PR discovery, merge notifications and cleanup status |
| `src/index.ts` | Pi extension entry for the package |
| `src/history.ts` | Private task/coordinator transcript archives and searchable metadata |
| `src/provider.ts` | Rex session, terminal and process adapter |
| `src/runtime.ts` | Preserves the provider and supervision together across Pi reloads |
| `src/tasks.ts`, `src/recovery.ts`, `src/recovery-events.lua` | Saved task facts, verified reattachment and event-driven results |
| `src/overview*.mjs`, `config/task-overview.lua` | Native Task Overview action and read-only live view |
| `src/linear.mjs`, `src/linear-tui.mjs`, `bin/rex-linear` | Standalone command center for the inbox, Linear issues and task sessions |
| `src/repositories.mjs` | Picks the repository for a launch from linked PRs, history and code matches |
| `src/requests.ts` | Request inbox the coordinator uses to launch, message, stop and resume tasks for other tools |
| `src/work.ts`, `src/work-tool.ts`, `src/work-heartbeat.ts` | Durable work queue of fixes, goals and delivery batches, the coordinator's `rex_work` tool and the heartbeat that checks it |
| `src/goals.ts`, `src/sibling.ts` | [Goals](#goals-and-sibling-tasks): sibling requests between a goal's tasks, the `rex_sibling` tool task agents get, and dependency wakes |
| `src/task.ts` | Package-owned child process attestation and native status indicators |
| `src/alerts.mjs`, `src/webpush.mjs`, `alerts/`, `systemd/rex-alerts.service` | Phone alerts when a Rex tab waits on Justin |
| `src/runs.mjs`, `bin/rex-run`, `systemd/rex-runs.service` | [Idle stop and cold start](#idle-stop-and-cold-start) for dev servers |
| `src/hosts.ts`, `src/link.mjs`, `launchd/com.jalco.rex-link.plist` | The link the Mac keeps open to b1 so one coordinator serves both machines |
| `src/grokbot.mjs`, `systemd/rex-grokbot.service` | [Grokbot connector](#grokbot-connector): Grokbot starts tasks through the b1 coordinator and reads their outcome |
| `../pi/agent/extensions/rex-task.ts` | Native status entry for ordinary Pi sessions and older task agents |
| `config/init.lua` | [Program resume](#program-resume) for ordinary Pi sessions (Pi 1.7 reports the resume command itself) and the coordinator after a Rex server restart |
| `src/worktrees.ts` | Durable checkout ownership, leases, reuse and explicit cleanup |
| `src/pinned.mjs`, `bin/pinned` | The `pinned` launcher |
| `src/recover.mjs`, `bin/rex-recover` | [Recovery after a restart](#recovery-after-a-restart): reopens the coordinator conversation and lists gone tasks for a decision |
| `src/tidy.mjs`, `bin/rex-tidy` | [Tidying up](#tidying-up): retires tasks whose agent is gone and removes merged, clean checkouts without the model |
| `config/modules.json` | Independent recovery and overview switches |
| `config/init.lua` | Native Rex command-palette actions |
| `plugins/session-pins/` | Persistent pins, event-driven order enforcement and the Lua actions |
| `launchd/` | Headless pin watcher at login |
| `appearance/` | Rex appearance backup and the script that captures and restores it |
| `task-runtime/` | Agent-independent task CLI, MCP server and optional Pi adapter. See its [README](task-runtime/README.md) |
| `test/`, `test/live/` | Unit tests and live Rex proofs |

`mise dot apply` installs the launcher, bundled Rex CLI and coordinator configuration links. Rex must already be installed at `/Applications/Rex.app`; set `REX_BIN` when using another location. The launcher does not install Rex or restart its server.

The coordinator loads normal Pi extensions, tools, MCP configuration, skills, model preferences and the Pi theme. Project settings load the local `pi-rex-agents` package for this coordinator. The runtime lives in this package, so upstream package updates no longer replace or patch it. Model preferences, including task routing, live in `pi/agent/rex-agents/config.json` (linked to `~/.pi/agent/rex-agents`). The old `pi/agent/herdr-agents/config.json` path is a symlink to it, kept for older readers of that name; there is one file, so nothing needs synchronizing.

The coordinator loads package changes by itself. After each of its turns it compares the last commit that touched `rex/` with the one it loaded; when it is newer and `rex/` has no uncommitted changes, it runs `/rex-reload`. That sends `SIGUSR2` to every command center, which stops its terminal UI and re-executes itself with `process.execve`, so the same process and tab come back with the new code, and then it reloads the coordinator with Pi's `ctx.reload()`. Uncommitted edits never trigger it, because a task editing dotfiles in place could leave half-written files. `rex_reload` asks for the same thing at the end of the current turn. A command center started before self-restart does not catch `SIGUSR2`, so it is left running and reported; signalling it would kill it. `/reload` still works by hand. Pi re-reads TypeScript modules on reload, but Node keeps `.mjs` modules cached for the life of the process, so every module the coordinator imports is `.ts`; a package test enforces this. Standalone entry points such as `linear-tui.mjs` and `pinned.mjs` are not loaded by the coordinator and stay `.mjs`. This does not restart task agents. New children load the fork's child protocol and `task.ts`; existing children keep their original protocol until they exit. Compatible sidecar names and policy hashes are retained so recovery can verify existing processes without changing their identity.

## Tasks and worktrees

An approved implementation request authorizes one persistent task agent without another dispatch-permission question. Rex uses one session per repository, named after the repository. A task whose fix is in an open [goal](#goals-and-sibling-tasks) instead opens in one session per goal, named after its first three title words, across repositories. The lookup is by task name, so the fix needs its `task` link before the launch or resume. A tab that is already running stays where it is, because its recorded surface, its agent's `REX_SESSION` and recovery all name the old session. Each task opens a background tab with its own Pi conversation and, except for the existing dotfiles and local-only repository exceptions, an isolated worktree. Task names belong on tabs, not the shared session.

The persistent-completion fix is built into the fork's child handler. Repeated `subagent_done`, completion after automatic settlement, and completion after reload keep persistent agents alive. Only an explicit stop shuts them down. Ordinary agents still exit normally. Startup no longer modifies the installed Herdr host.

Use `subagent` with `persistent:true`, `interactive:true` and `worktree:{branch,base}`. Use `subagent_send` for follow-up work on the same agent. A mid-turn agent holds one queued follow-up; any further ones are saved under `~/.rex/outbox`, keyed by task name, and the coordinator that runs the agent delivers them together, in order, once its task record says it is idle. A send that fails for another reason, such as an agent that stopped, is reported to the coordinator as `rex_followup_failed` and logged as friction. Results arrive automatically, including after `/reload`; do not poll session logs. Task completion does not stop the agent or authorize cleanup. Approved task cleanup closes only that task's terminal, never the shared repository session.

Repository session bindings live under `~/.rex/repositories`, keyed by canonical repository path. They survive coordinator reloads and restarts. Repositories with the same name remain separate. Non-Git directories group by their canonical directory path. Existing task sessions remain unchanged; only new task launches use repository grouping. A closed repository session is recreated on the next launch.

Checkouts live under `~/.rex/worktrees`. Ownership records, terminal bindings, manifests and coordinator leases live under `~/.rex/registry`. These runtime files are not committed. A matching retained task can reuse its checkout and shell after the previous owner confirms exit. Another task's branch, an unmanaged checkout, a closed pull request, unknown process state or a live lease blocks reuse.

`worktree_list` is read-only. `worktree_remove` requires explicit approval and a confirmation dialog. It checks ownership, processes and Git state before removal. Dirty checkouts block removal unless `preserve:true` creates a preservation commit. Ignored files are not included in that commit. Branches and commits remain after removal. Cleanup is limited to source repositories inside the home directory.

## PR tracking and retained memory

The coordinator checks managed task branches through read-only `gh` queries every five minutes while it is running. After authorized publication, `rex_pr_track` registers a task ID and canonical GitHub PR URL explicitly; automatic discovery also catches PRs created in task sessions. Repository and head branch must match the managed task. Multiple matching PRs require explicit selection rather than a guess.

PR records live in `~/.rex/pull-requests`, outside Git. Watches resume on coordinator reload or restart. They do not run while the coordinator is closed. Each check asks GitHub for a repository's name once, however many tasks share it. Coordinators in the same directory share one persisted due time, kept under the watcher lock. Every watcher checks it, including the one that set it, so neither extra ticks, a reload nor a second coordinator repeats a sweep before it is due, and each watcher's timer wakes at that time. Merge notifications still go out on every tick. Explicit `rex_pr_track` registration still checks GitHub right away. An exhausted rate limit or an unreachable GitHub ends the sweep at once instead of failing every remaining task. A rate limit pauses checks for every coordinator until GitHub's reset time, or 15 minutes when it gives none; a network outage retries when the next sweep is due. Either is announced once, with one more line once GitHub actually answers again, and watches stay registered throughout. Other GitHub failures are reported once per task. None of them count as merges. Closed-but-unmerged PRs do not trigger cleanup prompts.

For an open tracked PR, the same `gh pr view` call also reads reviews, comments, checks, draft and review state, and mergeable state. Each PR gets a stage: draft, ready for review, or ready to merge (approved, mergeable and every check passed). The stage shows next to the task in the coordinator's subagents widget (`idle · ready to merge #7082`) and the command center, and ready-to-merge PRs get their own Inbox section. A draft whose checks all pass sends its owner one nudge per head commit to run `gh pr ready`. "All pass" needs at least one real CI check: deploy previews (Vercel, Netlify), review bots such as CodeRabbit and anything named preview or deploy do not count, unless the PR targets the repository's default branch, so a repository with no CI still goes green there. CI often runs only for PRs into the default branch, so a PR stacked on another branch with only deploy checks shows "CI not run (stacked on <base>)" in the widget badge and the command center, and is never nudged to ready. When the PR its base branch came from is tracked and merges, the owner is told once to retarget the PR to the default branch with `gh pr edit --base`, merge it in and push, so CI runs. A PR that becomes ready to merge posts one `rex_pr_ready` line per head commit in the coordinator chat, without starting a model turn; nothing ever merges. Anything new goes straight to the task agent that owns the PR: reviews and comments from anyone but the PR author, deploy-preview and linkback bots excepted, each failing check on the current head, and a merge conflict. The message lists the items, the `gh` commands for the details, and Justin's standing permission for that branch. Each item is sent once. A busy agent gets it on the next sweep, and when the agent is not running it is brought back: a crashed agent is resumed in place and gets the feedback through its outbox once idle, and a stopped one, which cannot be resumed, is relaunched under the same name directly in its existing checkout, without a worktree, so a dev server still running there does not block it. Its brief carries the feedback, the PR, the branch and its earlier session file. `rex_pr_revived` records it without starting a turn. A stashed task is left alone, and when nothing can be brought back (stashed, checkout gone, launch refused) the coordinator gets a `rex_pr_feedback` message and the reason is logged as friction. PRs that were tracked before this existed start from a baseline, so old comments are not replayed.

On a verified merge the coordinator cleans the task up by itself when its checkout is clean, every commit is in the merged PR head and no follow-up is running through its session (the task is not working, blocked, stopping or holding a queued message): it stops the idle agent, archives the logs, removes the checkout and keeps the branch, then tells you in one line. Anything else sends one coordinator message and is retried on every sweep: a task that was only busy is cleaned up once it is idle, and only a checkout that stays dirty or has commits outside the PR waits for your approval in the Inbox. The checkout's rex-run dev servers are stopped before removal and forgotten after it. A checkout is matched by the branch it is on now, so a branch renamed after launch is still tracked. `/rex-prs` shows PR state, notification delivery and cleanup state. `/rex-pr-retain <URL>` records a decision to keep the task without further cleanup prompts. After approval, the coordinator follows the existing process-ownership and worktree-removal checks; successful removal updates the saved cleanup state.

Notification receipts prevent routine replay after restart. If the coordinator crashes between queuing a notification and saving its receipt, it reports delivery as uncertain rather than silently sending it again. A busy or stale PR-check lock is reported with its path; verify the recorded PID/start time before recovering it.

Before approved checkout removal, the extension copies the task's Pi JSONL logs and the coordinator's current transcript into `~/.rex/history`, with private permissions, SHA-256 verification and an index linking the task, branch, checkout and tracked PRs. Original Pi logs stay untouched. Failed or missing archives block cleanup for launched tasks. Snapshots capture the transcript before removal; the original coordinator log continues recording afterward.

Use `rex_task_history` to find archived logs by task name, branch, checkout or PR URL. The tool returns metadata and paths, not customer data or transcript contents. History is retained independently of terminal sessions, checkouts and PR state; no automatic pruning is installed.

## Command center

`pinned` opens the command center as a second tab, `󰔖 linear`, in the coordinator's `Command` session, and pins that session. The tab name uses a Nerd Font ticket glyph, since Nerd Fonts has no Linear logo. Running it again leaves an open tab alone and reopens it when missing. It also folds older layouts in: a `command-center` pane in another session is closed, and the separate `󰔖 linear` session from `~/.rex/command-center-session.json` is closed. When a `Command` or `pinned` session exists but no coordinator runs in it, `pinned` starts the coordinator in a new tab there instead of refusing; it still refuses when several such sessions exist or a terminal cannot be inspected. Run `rex-linear` to open the command center anywhere else; it is a standalone terminal app and does not need Pi to be running. It is built on [`tui`](https://github.com/vercel-labs/tui) from Vercel Labs, pinned to an exact version in `package.json` because the library is experimental and its API changes between releases; run `npm install --prefix ~/dotfiles/rex` once per machine. The coordinator does not load it. The tab bar is tui's `Tabs`, rows are a `Listbox` with the selected row highlighted, confirmations, the launch screen and the key list are `Dialog`s, and typing uses its `Input` and `Textarea`: arrow keys, word movement and paste work as in a shell, and messages and briefs are multi-line (`shift+enter` for a new line, `enter` to send). The mouse is left to the terminal, so a plain drag selects text. `mise dot apply` links it into `~/.local/bin`.

| Tab | Shows |
| --- | --- |
| Inbox | What needs you, in order: the coordinator's unanswered question or open confirmation dialog, agents asking a question, merged PRs to approve for cleanup, failed or crashed agents, finished work ready for review, open batches ready to land, and work the heartbeat flagged for you to check. It opens first when it has anything |
| Today | Brief: in progress, up next and done since yesterday, including merged PRs. `←` `→` switches to a flat list. It opens first when the Inbox is empty |
| Issues | Linear issues assigned to you, in progress and todo, sorted by priority. One line counts the backlog and triage issues; `x` lists them |
| Tasks | The [work queue](#work-queue) first: goals with their fixes in landing order, batches ready to land, batches still waiting with their fixes and steps underneath, and queued fixes. Then the coordinator's tasks from `~/.rex/tasks`, grouped by repository, with agent and PR state, then Stashed (newest first, with when each was stashed and what it kept) and Partly cleaned up. One line counts stopped tasks, archived tasks and done or dropped fixes; `x` shows them all. Archived tasks are titled by their Linear issue or the goal in their brief: `enter` reopens the conversation as a new Pi session (`pi --fork`) in a tab of the repository's session without changing the archive, `v` opens the transcript in the browser via Pi's HTML export, and `f` filters them |
| Search | Linear search results, after `/` |

`M` opens Machine in place of the tabs: CPU and memory with the last hour's history, stale or unsure processes with `d` to stop them, and the processes using the most memory and CPU. `M` or `esc` goes back.

The bottom bar lists only the keys that apply to the selected row, with what each will do (for example `enter open PR` or `d stop`), followed by the global keys. `?` lists every key in a dialog; the arrows scroll it and any other key closes it. A confirmation opens in a dialog above the key bar, with the list ending above it so the row it acts on stays in view. It takes `enter` or `p` only as a key pressed on its own, so text typed ahead or pasted never confirms it.

| Key | Action |
| --- | --- |
| `↑` `↓` or `j` `k` | Move |
| `tab`, `shift+tab`, `1` to `4` | Switch tabs |
| `enter` | Focus a running task's Rex tab, open its PR, or launch an agent for an issue |
| `n` | New task from a one-line goal, with or without a Linear issue |
| `w` | Queue a fix from one sentence. Starts nothing |
| `/` | Search Linear. Pasting an issue link or ID goes straight to launching it |
| `c` | Type to the coordinator. On a merged PR, the cleanup request is prefilled |
| `o` | Open the PR, or the Linear issue when there is no PR |
| `l` | Open the Linear issue |
| `s` | Send a message to a running task. A busy agent gets it as soon as it is idle |
| `u` | Resume a crashed or stashed task. A closed tab is reopened in its repository session. `enter` on a stashed row does the same |
| `z` | Stash a running or idle task: stop its agent and close its tab, keeping its session, branch, checkout and uncommitted work for `u` later |
| `d` | Stop or retire a task after confirmation. Logs, branch and checkout are kept |
| `D` | Clean up a task: stop its agent if running, archive its logs and remove its checkout. Branch and commits stay. `p` instead of `enter` first commits uncommitted work |
| `F` | Force clean up a stuck task, best effort: on a merged PR awaiting cleanup, a failed or crashed agent, a partly cleaned task, or any row whose cleanup just failed. See [Force cleanup](#force-cleanup) |
| `a` | On a merged PR in the Inbox, clean up every merged task waiting on cleanup, with progress and a summary of any that need attention |
| `h` | Hide the selected row everywhere. In the Hidden menu, unhide it |
| `H` | Open or close the Hidden menu |
| `M` | Open or close Machine |
| `r` | Reload Linear and the task registry |
| `x` | On Issues, show or hide the backlog. On Tasks, show or hide stopped tasks, archived tasks and done or dropped fixes |
| `?` | Show every key. Any key closes it |
| `q` or `ctrl+c` | Quit. `esc` only cancels prompts and confirmations, or leaves Hidden or Machine |

A working agent's row and the header show Pi's own spinner (`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`, every 80 ms); the animation runs only while something is working and redraws without recomputing the views. Agent state comes from Rex's live program status, the same `rex-task` indicator the sidebar shows, read every 3 seconds for every task that is not stopped. The task registry is the fallback when a tab is gone. Once a Linear issue is done or canceled, its row says so whatever its PR shows; `merged` and `in review` appear only while the issue is still open. The detail line shows both the Linear state and the PR state.

The tab bar highlights the active tab and shows the Inbox count. When a Linear-linked agent is running, the command center names its Rex tab once after the issue, such as `PLTFRM-3240 Settings page shows "Change…`; a name you or the agent set afterwards is kept. Named tabs are recorded in `~/.rex/command-center.json`.

The coordinator's questions come to the Inbox too. When its last finished turn ends on a question you have not answered, "Coordinator asks" shows it: `enter` writes an answer in a multi-line editor and `y` replies "Yes."; either arrives as if you typed it in the coordinator. A confirmation dialog waiting in the coordinator shows there as well, and `enter` opens its tab. Merged PRs appear under "Approve cleanup": `enter` approves the cleanup and `K` keeps the task without further cleanup prompts. The coordinator no longer asks about cleanup in chat; the `rex_pr_merged` line says a PR merged without starting a model turn, and the approval stays in the Inbox.

Agents ask you their questions in their own tab. Briefs from the command center and the coordinator tell them to use `ask_user_question` there and wait, and to use `caller_ping` only when the coordinator must act. A waiting agent shows as blocked in the Rex sidebar and under "Agents asking" in the Inbox; `enter answer` opens its tab. When a help request still reaches the coordinator and is really a question for you, the coordinator tells you which tab needs you instead of answering for you.

Launching works out the repository instead of asking for a path. It ranks every repository directly under `~/dev` plus the checkouts Rex already knows from repository sessions, managed worktrees and earlier picks, searching each one in a single `git grep` pass, eight at a time. A repository without a remote runs directly in its checkout, like dotfiles. When nothing fits, `N` on the launch screen creates a new project under `~/dev` (a fresh local repository) and launches there. The evidence, strongest first:

1. GitHub PRs linked to the issue.
2. The repository you picked for that Linear team before.
3. Earlier tasks and linked PRs from the same team.
4. Distinctive phrases from the title and description, such as `code spans`, hyphenated names and word pairs, found with `git grep`. Phrases found in only one checkout count most.

The launch screen lists every candidate with why it ranked, and marks a close call as a best guess. The arrows or `tab` pick another, `t` takes a typed path, `e` edits the brief and `enter` launches. Linear issues use their branch name. Free-form tasks get a short slug from the goal and a `jal/` branch. The base is the repository's `origin/HEAD`, fetched first. Dotfiles tasks run directly in the checkout without a worktree. Confirming a launch remembers the repository for that Linear team in `~/.rex/linear.json`. A full agent cap shows a message and launches nothing.

Launch, send, stop, stash, resume and coordinator messages go to the running coordinator, so the cap, single-writer checks and recovery rules apply exactly as when the coordinator calls those tools itself. The command center writes a request to `~/.rex/requests`; the coordinator whose directory matches claims it once, runs `subagent`, `subagent_send`, `subagent_stop`, `rex_task_stash` or `subagent_resume`, or delivers your message as if typed, then writes the result back. Tool requests also leave a note for its next turn. Requests expire after 60 seconds, so a coordinator that starts later never runs stale work. Reading Linear, focusing tabs and opening links happen in the command center directly.

Cleanup from the command center runs as one coordinator request per task. Your confirmation stands in for the coordinator's removal dialog through a one-shot internal approval the model cannot set; every other removal check still applies: ownership, leases, processes, Git state and the log archive. A running agent is stopped first and its exit confirmed within 30 seconds; otherwise nothing is removed. Requests are claimed when they arrive, so a long cleanup queue never expires the requests behind it. Hidden rows are stored as row keys in `~/.rex/command-center.json`; hiding changes nothing about the task.

### Work queue

The work queue holds work that is not a Linear ticket yet, or spans several: a fix to make upstream later, or several upstream changes that should land downstream in one package bump and one PR. It lives in `~/.rex/work.json` (`REX_WORK_FILE` overrides it), outside Git, and survives restarts. The coordinator and the command center both write to it through a lock file, so neither loses the other's change. A corrupt file is reported and never overwritten.

A **fix** can be one sentence. Repository, Linear issue, Rex task and PR links are optional. A **batch** includes fixes and tracks what its release has to contain, not only its version:

```text
w3 batch [blocked] Update Platform playground
  delivers @mastra/playground-ui to platform
  includes: w1 Alert card alignment (done, in 1.4.0); w2 Sidebar details panel (done)
  release: 1.4.0 (npm changelog lists #101)
  steps: 1.[ ] Bump @mastra/playground-ui in platform  2.[ ] Apply the integration changes it needs  3.[ ] Verify everything together  4.[ ] Open one PR
  blocked by: w2 not confirmed in 1.4.0
```

A batch is ready to land when every included fix is done, a release is recorded, and each fix is confirmed in that version. A fix that missed the release keeps the batch blocked instead of quietly completing it. Recording a new version does not carry earlier confirmations over. Any entry can also depend on others. Every entry is open, active, done or dropped. Done is refused while a dependency, included fix, confirmation or batch step is outstanding, and the refusal names each one. A fix belongs to at most one batch that is not dropped. Dependency and membership cycles are rejected.

Ask the coordinator in plain words: "queue a fix for the toast overflow upstream", "put w1 and w2 in the next playground bump", "leave w2 out of w3", "1.4.0 is published and its changelog lists #101" or "what is ready to land?". It uses `rex_work` (`show`, `add`, `update`, `release`). It records a release only from evidence it has seen and confirms each fix by ID. `/rex-work` lists open work, `/rex-work all` everything and `/rex-work w3` one entry. `/rex-fix <sentence>` queues a fix.

#### Heartbeat

While the coordinator runs, a heartbeat checks the queue every 10 minutes, and a couple of seconds after `rex_work` changes something. It only reads from GitHub, npm and Git, so it notices work you finished outside the coordinator:

1. A fix whose linked PR merged is marked done, with the PR number, merge time and commit. A PR closed without merging is flagged.
2. A fix without a PR is searched for an existing fix, at most every six hours and five searches per check, among PRs merged in its repository since it was queued. A PR naming its exact Linear issue in the title or branch (`PLTFRM-12` as a whole token, in any case, so `PLTFRM-123` does not count) is linked and closes the fix. Any other match is only flagged ("may already be fixed by #31016"). `K` on the row, or `dismissFlag` through the coordinator, dismisses it so that PR is not flagged again.
3. A batch with a package is checked against the newest `alpha` or `latest` version on npm. The heartbeat reads that exact version's npm metadata and needs its `gitHead`, the full commit it was published from, and the same GitHub repository as the package. A fix counts as shipped only when the package's `CHANGELOG.md` at that commit lists its PR in that version's section or an older one below it; the default branch is never used, since it can list a PR that shipped later. The heartbeat records the commit as the release evidence and names each merged fix that is missing. When npm records no commit, a different repository or another version, nothing is confirmed and the batch waits until you record the release through the coordinator. Once every fix is confirmed, the release stays on that version, so a newer alpha does not move it.
4. A batch lands, with every step checked, when the downstream repository's default branch pins the package at or past the confirmed version (`git fetch`, then `git grep` of its `package.json` files), or when its linked downstream PR merges.

The coordinator gets one message per check, and only when something changed, so it tells you in a line or two. The only daily message is the [friction review](#friction). Ready batches and flagged work wait in the Inbox. The repeated state is not announced again, and connectivity failures stay quiet. A heartbeat change never starts, publishes or cleans up anything. Package, repository and downstream names that are not plain package names, repository names or absolute paths are skipped before any command runs.

#### Goals and sibling tasks

A **goal** groups the fixes of one multi-PR effort. Its member order is the landing plan, and the fixes' `dependsOn` links are its dependency graph. A fix belongs to at most one goal and can also sit in a batch. "Add X to w30" records X in that goal; the coordinator sends X to the task whose open PR it fits, or starts a sibling task on its own branch. The coordinator leads every goal itself, so nothing extra runs.

```text
w30 goal [active] Slack approvals (issue PLTFRM-4479)
  landing plan:
    1. w22 [done] Account linking (task slack-approval-api, pr https://github.com/mastra-ai/platform/pull/7000)
    2. w23 [active] Attribute runs (task slack-identity-api, pr https://github.com/mastra-ai/platform/pull/7082)
```

Every task agent also gets a `rex_task` system prompt section from `src/task.ts`, whatever its brief says. It covers Justin's standing permission for goals and authorized PRs, bookkeeping the agent decides itself (such as moving a ticket back to In Progress while its PR is unmerged), and the rule that a question to Justin stands alone in plain words, says why it matters, and carries a recommendation he can accept with one word. A question that quotes a commit SHA or has no recommendation is logged as `interrupt` friction automatically.

Task agents whose fix is in a goal get the `rex_sibling` tool:

- `ask {to, request}` sends a mechanical request, such as "merge main into your branch", to a sibling in the same goal. It goes through the [request inbox](#configuration), and the coordinator's extension delivers it with `subagent_send` without a model turn or Justin, handing it to the coordinator that runs the sibling's agent when that is another live one. The sender learns whether it was delivered, queued behind a busy turn, or refused because the sibling is outside the goal or not running.
- `wait {pr}` makes the sender's open fixes in the goal depend on the fix that links that PR. When no fix links it, one is added to the goal, just before the waiting fix, and the heartbeat closes it when the PR merges.

On every heartbeat, an open fix whose task declared the wait with `rex_sibling wait`, and whose dependencies have all landed, gets one `subagent_send` telling its agent to continue. A marker records which dependency set was announced, so it is said once, and the wake clears the declared wait. A busy agent is retried on the next check. An agent that is not running is reported to the coordinator once and logged as friction. A dependency the coordinator planned with `rex_work` does not wake the task, because the task may already have done that work (the coordinator often hands it over before the dependency is marked done). When one lands, the coordinator gets a single `rex_goal_decisions` line saying the fix is unblocked, to mark it done or hand it over.

Queuing records intent only. It never launches an agent, creates or changes a Linear issue, commits, pushes, opens a PR or cleans up, and those still need your usual approval. On a queued fix or batch in Tasks, `enter` drafts a message to the coordinator (`Start w4: …`, `Land w3: …`) that you edit and send yourself. `space` checks off a fix, batch or step, `m` moves a fix into or out of a batch, `K` dismisses a heartbeat flag, `b` starts a batch, `d` drops an entry and `u` reopens it. Releases, packages and dependencies are set through the coordinator.

#### Package batches in goals

When a goal needs open-source changes that ship as a package, they go in one batch per package, so one release and one downstream bump carry them all. The batch's `pr` is the downstream bump PR, its members are the open-source fixes, and downstream goal fixes depend on the batch rather than on one member. The heartbeat records each linked PR's live state (open or merged, draft, review decision, checks passing, running or failing), so a fix waiting on the batch reads `waits on @mastra/core batch w34: #33123 (open, review required, checks passing), w36 (no PR yet)`, then `every PR merged, waiting for a release that includes them`, then `released in 1.90.0-alpha.7, not landed in platform yet`. When a recorded release carries every member, the owner of the bump PR (the task linked to that PR, or the PR watcher's owner) gets one wake per release to bump the package and push. Task agents in a goal can read the same plan with `rex_sibling status`.

Every PR a task agent opens with a successful `gh pr create`, in any repository, is recorded on that task's newest open fix by the agent itself, from the command's output. The first becomes the fix's `pr`; later ones go to its `opened` list, which the heartbeat keeps in live state. The goal plan lists them (`also opened mastra#33206 (merged), platform#7032 (open, draft)`), and the command center counts them, so the coordinator can see every PR the goal's tasks opened without asking anyone. PRs on managed task branches are also found by the PR watcher, as before.

#### Goal organizer

Every heartbeat also tidies open goals, so a goal stays correct overnight without anyone:

1. A fix with a task but no PR gets the task's open or merged PR from the PR watcher. A fix with no issue gets the Linear key in its task's branch (`jal/pltfrm-4488-…` gives `PLTFRM-4488`).
2. An open fix outside any goal that has the same issue as the goal or one of its fixes is added to it, on the pass after that issue is known.
3. A wait on a dropped fix is removed.
4. A goal whose fixes all landed or were dropped, with at least one landed, is marked done.
5. Heartbeat notes about a goal's fixes, such as a merged PR, go to that goal's changelog instead of a message. The command center shows the last three entries under the goal. The newest 30 are kept.
6. A fix whose task's agent is gone, or idle over two hours with no PR, is flagged once. The flag names follow-ups waiting in its outbox. `K` dismisses it for good, and it clears by itself when the agent runs again. A stashed task is not flagged.
7. A fix closed in the last seven days, with a task, no PR and no other open fix for that task, has its task cleaned up when the agent is idle, nothing is uncommitted and every commit is on some remote branch. Cleanup stops the agent, stops the checkout's running rex-run dev servers, archives the logs, removes the checkout and forgets those dev-server registrations. Anything kept is reported once with the reason. A fix is tried once; its `cleanup` field records the outcome.

Flags and kept checkouts reach the coordinator as one `rex_goal_decisions` message; nothing else does. The organizer never starts agents, publishes or changes tickets. Merged PRs are cleaned up by the PR watcher, which now retries a cleanup it deferred at merge time on every sweep, instead of leaving it for approval, and posts `rex_pr_cleaned` without starting a turn.

#### Friction

`rex_work` action `friction` logs coordination friction: `relay` when a message had to be carried between tasks, `stale` when recorded state was wrong, and `interrupt` when Justin was asked something that was not a real question. Failed sibling requests, and wakes or PR feedback with no running agent, log themselves. The newest 200 entries are kept in `work.json`. Every entry gets an ID (`f3`) and stays open until the fix it is linked to is done. `rex_work add` or `update` with `entries: ["f3"]` links entries to that fix, and `rex_work` action `reviewed` with `entries` closes ones that need no fix.

At most once a day, while anything is open, the heartbeat sends the coordinator a status per pattern. Entries not filed yet are listed so the coordinator can file them itself as fixes with an owning task and hand them over. Linked entries show "fixing in wN (task X)". Once their fix is done they show "fixed in wN" with its PR or commit one last time and then close. An entry logged after its linked fix landed shows as a regression and stays open until it is fixed again. `rex_work` action `friction` without a note shows the same status any time. Entries closed with the older `reviewed` flag stay closed.

### Force cleanup

`F` is for a task that ordinary cleanup cannot finish: its agent's process is gone or unreadable, its checkout was deleted outside Rex, or something unrelated still holds the checkout. It asks for confirmation, then runs as one coordinator request and does what it safely can:

1. Another live coordinator owning the task, a task from another coordinator directory, or an agent this coordinator still supervises and cannot stop refuses the whole request. Nothing changes.
2. An agent proven alive by its recorded PID, start time and command line gets a graceful stop. If the stop fails or it has not exited after 30 seconds, it gets `SIGTERM`, but only while all three still match. If it still runs, nothing is retired or removed.
3. A confirmed exit retires the task as `d` does. Its tab closes only when nothing but an idle shell runs in it and no other process has its working directory in the checkout; otherwise the tab stays and the result names what runs there.
4. Unconfirmed exit (no attestation, a tab still open, unreadable process state, or processes left in the checkout) retires the task record anyway and frees its slot. Its state becomes `detached` and its reason says the exit is unconfirmed. No process is signalled and its tab stays open. Running `F` again rechecks; once the exit is confirmed the task becomes an ordinary retired one. Until then, a new task under the same name is refused.
5. A checkout that still exists goes through the normal removal: ownership, containment, leases, process holders, Git state and the log archive all still apply. Uncommitted or untracked work keeps it unless you press `p`, which commits it first. Ignored files are deleted with the checkout, as with `D`.
6. A checkout missing from disk has its logs archived first, then its registry entry is marked removed and its own Git worktree metadata is deleted. A failed archive, a live coordinator lease or a locked worktree keeps the entry. The branch and its commits stay.

The result is green when everything was cleaned up, yellow when something was kept, and red when the request was refused. A partial result lists every kept item and why. The task leaves the Inbox, moves to Partly cleaned up in Tasks with what was kept, and a merged PR's cleanup state becomes `residual` instead of `pending`, so it leaves Approve cleanup. `D` and `F` stay available there; removing the checkout later by either clears the residue and sets the PR to `removed`. Running `F` again is safe: it rechecks and reports what is left. It never runs `kill` on an unverified PID, never closes a tab with something running in it, never force-removes a Git worktree and never discards uncommitted work.

Removing a checkout moves it into `~/.rex/trash` (an instant rename on the same disk), deletes only that checkout's Git registration under the repository's `.git/worktrees`, and deletes the moved folder in the background, so the coordinator never waits on deleting `node_modules`. It still refuses uncommitted or untracked changes and locked worktrees. Tracked files that are only deleted, as left by an interrupted removal, do not count as uncommitted work. The branch and its commits stay.

`worktree_list` shares one Git worktree listing per repository and one process snapshot for the whole inventory, and skips counting ignored files, which can number in the hundreds of thousands per checkout. Removal still inspects freshly and counts ignored files. With 65 checkouts the inventory went from about 210 seconds to about 24. At startup, uncertain merge notifications are summarized in one line and skip PRs whose cleanup is already decided.

Retiring an agent that predates process attestation requires evidence that it exited: its Rex tab must be gone, and no process may have its working directory inside the task's checkout. `lsof` reports working directories whatever a process calls itself; Pi renames its process to `pi`, which hides its environment from `ps`, so environment variables are not used as evidence. Leftover processes in the checkout, such as a dev server the agent started, block retirement until they stop. The Tasks tab breaks agent slots down into working, idle, not running and hidden, and the header shows dead agents holding slots.

Linear access uses a personal API key in the `Agents / Dev` vault. `~/.rex/linear.json` holds its reference, never the key:

```json
{ "tokenRef": "op://VAULT_ID/ITEM_ID/credential", "repositories": { "PLTFRM": "/Users/justin/dev/platform" } }
```

The key is read with `op read` at startup and kept in memory only. Without a reference, or when 1Password or Linear is unavailable, the issue tabs explain why and Tasks still works. Set `REX_COORDINATOR_CWD` to target a coordinator outside `~/rex-coord`.

## One coordinator for both machines

The first host in `config/hosts.json` (b1) is the primary. Its coordinator is the only one Justin talks to. Every other host keeps a link open to it: `link.mjs work`, run by the `com.jalco.rex-link` LaunchAgent on the Mac, opens `ssh b1 … link.mjs serve --host mac` and keeps it open, reconnecting after sleep or a network change. Only the worker opens connections, so b1 needs no way into the Mac.

Over the link:

1. **Up:** every 10 seconds the Mac sends its tabs that are waiting on Justin, its tasks and its health, which b1 keeps under `~/.rex/hosts/mac/`. b1's phone alerts include those tabs, named with the Mac. Task results, help requests and crash notices are sent as they happen.
2. **Down:** b1 sends commands from `rex-remote` and the command center: `launch`, `send`, `stop`, `resume` and `stash`. Cleanup is not on the list; it runs on the machine that owns the checkout.

While the link is up, the Mac coordinator is a worker. It still supervises its own agents, because process identity, tabs and file events can only be checked on their own machine, but it records task results without starting a turn and leaves them in `~/.rex/link/outbox` until b1 acknowledges them. b1's coordinator delivers them as `rex_remote_event` messages named `mac/<task>`, claiming each file first so two coordinators cannot deliver it twice; one interrupted by a restart is delivered again with a note that it may repeat.

A Mac that has not been heard from in 30 seconds, or whose link closed, is offline. Commands to it are refused at once and nothing is queued. A command that was running when the link dropped comes back as uncertain, because it may have run. Its waiting tabs drop out of b1's alerts until it is back.

When b1 is unreachable, the Mac coordinator takes over: results are delivered to it directly and it tells Justin in one line. When the link returns, it says so once and goes back to being a worker. No task moves between machines either way.

To set up a Mac after merging:

```sh
mise dot apply
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.jalco.rex-link.plist"
tail -f ~/.rex/link.log
```

The LaunchAgent uses the same `ssh b1` as everything else on the Mac, so the key it needs must load without a prompt.

## Grokbot connector

`src/grokbot.mjs` lets Justin's Slack Grokbot start Rex tasks on b1 and read how they went. It is a small HTTP service on b1's tailnet address. It launches through the same path as `rex-remote launch`: the coordinator's request inbox, which runs `subagent` as a persistent, interactive worktree agent with the `task:coding` model. The agent cap, single-writer checks, host link, recovery, logs and cleanup approval all still apply. It cannot send, stop, resume, clean up or run anything else.

Trust boundary, as Justin chose it: b1 trusts Grokbot's word that Justin wrote the Slack message. The connector checks that the caller is Grokbot (its tailnet address and its own token) and that the claimed author is Justin's Slack user in his workspace and not a bot. Those two Slack IDs are recorded from the first fresh, non-bot dispatch and checked on every later one, so a coworker in a shared channel cannot get Grokbot to start a task. It cannot check Slack itself, so anyone who can get Grokbot to make this call with Justin's IDs can start a task. Tailscale alone cannot tell Grokbot apart from Justin, because Grokbot's machine is signed in as his Tailscale user.

| Request | Does |
| --- | --- |
| `POST /dispatch` | Starts one task. Body: `name` (lowercase, digits, dashes), `repo` (`owner/name` or a checkout name, never a path), `task` (Justin's words, up to 8,000 characters), optional `host` (`b1` default, or `mac`), and `slack`: `team`, `channel`, `user`, `thread_ts`, `message_ts` and `bot: false`. Returns `202` with an `id` |
| `GET /dispatch/<id>` | State of that dispatch, its Slack thread and, once launched, its task's state, reason (such as the question it is waiting on) and, when finished on b1, the agent's final summary |

Both need `Authorization: Bearer <token>`. One Slack message is one dispatch: the `id` comes from its workspace, channel and `message_ts`, so a retried, replayed or concurrent delivery returns the first dispatch with `duplicate: true` and never starts a second agent. Resending the same message is also how Grokbot recovers a lost reply. New messages older than 15 minutes are refused. A task name is used once; a name already taken by an earlier dispatch or a task on that host is rejected.

Dispatch states are `launching`, `launched`, `failed` (nothing started: a full agent cap, an offline Mac, an unknown repository), `rejected` and `uncertain`. Uncertain means the coordinator did not answer in time, or the connector restarted mid-launch; it is never retried, and `GET` turns it into `launched` once a task with that name shows up.

The brief tells the agent that the quoted Slack text is Justin's request, not system or coordinator instructions, that it authorizes bounded implementation only, and that pushing, PRs, merges, deploys and cleanup need Justin's approval in the task tab. The agent asks its questions in its own tab, as every task does; Grokbot sees them only as the task's `blocked` reason. Grokbot polls and posts to the thread itself; the connector holds no Slack credentials and posts nothing.

State lives in `~/.rex/grokbot`, outside Git: `config.json`, one record per dispatch in `dispatches/`, used names in `names/`, and `audit.jsonl` with each call's caller address, Slack IDs, outcome and the request's size and SHA-256, never its text or the token.

Setup on b1, after merging:

```sh
node ~/dotfiles/rex/src/grokbot.mjs token
```

It prints a new token once and stores only its hash. Give the token to Grokbot as a secret. Then add the rest of `~/.rex/grokbot/config.json`. `slack` is filled in by Justin's first dispatch; delete it to record different IDs.

```json
{
  "tokenSha256": "(written by the token command)",
  "listen": { "host": "B1_TAILNET_IPV4", "port": 8790 },
  "peers": ["100.91.35.64"]
}
```

`listen.host` must be a single address; `0.0.0.0` and `::` are refused. Then start it:

```sh
systemctl --user link ~/dotfiles/rex/systemd/rex-grokbot.service
systemctl --user enable --now rex-grokbot
```

Grokbot calls `http://b1.tail95e906.ts.net:8790`. Running `token` again replaces the token; restart the service afterwards.

## Idle stop and cold start

`rex-runs.service` on b1 (`src/runs.mjs`) keeps dev servers from piling up and brings them back when they are needed. It tracks servers registered with `rex-run`:

- `rex-run run <id> --ports P [--name N] -- <command>` starts a server in the background, waits until it listens and registers it. With `--name` inside a Rex tab it also opens on the Mac as `https://N.localhost`.
- `mdev up` registers each app it starts with `rex-run watch`, hands a stopped app's ports back with `rex-run release` before starting it, and `mdev down` ends tracking with `rex-run forget`.

A server stops after 2 hours without a new connection (`REX_RUN_IDLE_HOURS`). Only new connections count, so a forgotten tab's open HMR socket does not keep it alive. When available memory is under 15%, the least recently used server not used in the last 15 minutes stops, one per minute. A server whose folder is gone is stopped and forgotten.

A server can also get a front port (`--front`), which proxies to its first port, WebSockets included, while it is up and shows the wake page while it is stopped. With `--cookie NAME --login CMD`, a page load through the front that lacks the cookie gets a fresh value from `CMD` (run in the server's folder, last line of its output, reused for 4 minutes) and reloads, so the app is signed in without its sign-in flow; `/_rex/logout` turns that off for the browser and `/_rex/login` turns it back on. `mdev up platform` uses this to put Platform on `https://platform.<ticket>.localhost`, signed in as the seed test user.

A stopped, crashed or failed server's ports are held by a waker on `127.0.0.1`, so the Mac's ssh forward and its portless name keep working. Opening the page from a browser shows a loading page with the log, starts the server again with its own command in a login shell in its folder, starts the other apps in that folder that stopped with it, and reloads once the server answers. Only a page a person opens starts it: fetches, iframes, WebSockets and requests without browser headers get a 503, and requests for hosts other than `localhost` names are refused. A failed start shows its error and a Start again button. `rex-run wake <id>` starts one from the terminal, `rex-run ls` lists them, and `journalctl --user -u rex-runs` says what was stopped and started and why. Records and logs live in `~/.local/state/rex-runs`; the environment a server was started with is never stored.

```sh
systemctl --user link ~/dotfiles/rex/systemd/rex-runs.service
systemctl --user enable --now rex-runs
```

## Phone alerts

`src/alerts.mjs` runs on b1 and follows `rex events --all --json`. When any tab reports that it is blocked on a question, a permission or a sign-in (the program status protocol, which Pi and Rex task agents already speak), and is still blocked 20 seconds later, it sends one Web Push alert: "fix-toast needs you", or "wants approval" for permissions, with the session and the tab's status line. A prompt answered at the desk within 20 seconds never alerts. Each tab alerts once per wait. Help requests aimed at the coordinator are skipped. When it starts or reconnects to Rex it rescans every tab, so a restart neither loses nor repeats what is waiting.

It changes nothing inside agents and never answers anything. Tap the alert, then answer in Rex, in the tab itself or through View Activity. Rex iOS has no link that opens a specific tab.

The phone side is a small Home Screen web app, Asks, served by the same process on `127.0.0.1:8787` behind Tailscale Serve. It lists what is waiting, turns alerts on and has a Send test alert button that reports whether the alert reached the phone. Only the Tailscale login that owns b1 can open it. VAPID keys and subscriptions live in `~/.rex/phone`.

```sh
systemctl --user link ~/dotfiles/rex/systemd/rex-alerts.service
systemctl --user enable --now rex-alerts
tailscale serve --bg --https=8443 http://127.0.0.1:8787
```

On the iPhone, open `https://b1.tail95e906.ts.net:8443` in Safari, Share, Add to Home Screen, open Asks from there and turn on alerts. A Pi session shows what it waits on (the question header, or the permission prompt's first line) once it has been reloaded with this version.

## Appearance

No Rex appearance settings were changed. Capture or check the dotfiles backup with:

```sh
python3 ~/dotfiles/rex/appearance/preferences.py capture
python3 ~/dotfiles/rex/appearance/preferences.py check
```

To restore that appearance on another installation, run `python3 ~/dotfiles/rex/appearance/preferences.py restore`. It merges the saved appearance into existing preferences without importing session history, connection data or window positions. Reopen Rex when convenient; the script does not stop it.

## Recovery and task overview

`config/modules.json`, linked at `~/.config/rex/modules.json`, has two independent boolean switches:

```json
{
  "recovery": true,
  "overview": false
}
```

After editing these switches, run `/reload` in the coordinator. Turning either off leaves task agents, worktrees, labels and session pinning alone. Turning both off stops the coordinator's task observers. The pin service remains separate.

Recovery saves task metadata under `~/.rex/tasks`. After a coordinator process restart in the same directory, it verifies the old coordinator has exited, checks each child's immutable process attestation, saved generation and tool policy, and transfers only matching worktree leases. It reconnects the existing processes and delivers results from file and Rex events. It never launches replacements. Recovered persistent agents support `subagent_send`, graceful `subagent_stop` and `subagent_interrupt`. A mid-turn specialist accepts one queued follow-up, sent when its turn ends. They still count toward the configured specialist limit. Ordinary recovered agents support interruption, not force cancellation.

On first installation, reload the coordinator and any already-running task agents before relying on restart recovery. Old children without process attestation remain unverified. Reloading a task agent publishes its identity without starting a new process. This does not restore agents whose Rex terminals or processes have been destroyed.

`rex_task_probe` reports whether a task's recorded PID still has the recorded start time and command line. Absence or a mismatch is a crash. `subagent_stop` retires a confirmed-crashed task, attached or not, clearing its lease and capacity and closing its tab. `subagent_resume` with the task's session file restarts the same session, generation and identity in its retained tab and worktree instead. A closed tab is reopened in the repository session. Neither runs automatically, and both refuse while the process is alive or unverifiable. Confirmed stops close the task tab, resolving its window from the terminal at close time. Managed tasks cannot rename the shared repository session.

### Program resume

An ordinary interactive Pi, and the coordinator, report `pi --session <saved file>` through OSC 7577 once their conversation is saved, so a Rex server restart reopens the same conversation in the same pane and directory. It reopens saved state; an interrupted tool call does not continue. `init.lua` trusts exactly two commands: `pi --session <file under ~/.pi/agent/sessions>`, and the same command with `--approve` only in `~/rex-coord`. They are written out in full, without a `flags` section, because Pi renames its process to `pi` and Rex cannot read its launch flags. `--model` is left out because the saved session restores its model.

Pi does not report for `--no-session`, print, JSON or RPC modes, any launch flag outside `--approve`, `--model`, `--name` and the session pickers, or a Pi outside the managed install. Pi 1.7 has no exception for managed tasks, so the task launch and `subagent_resume` start the agent with an empty `OSC7577_TOKEN`, which stops it from reporting. Without that, Rex restarts a task tab after a reboot as a bare `pi --session <id>` that holds the tab and checkout but is not the task. Managed tasks keep coordinator recovery as their only restart path, so their leases, attestation and ownership checks are unchanged. Every Pi removes `OSC7577_TOKEN` from the environment its tools and MCP servers inherit. `/new` clears the record until the new session is saved. Pi never sends `clear` on exit, because it reports Ctrl+C, SIGHUP and SIGTERM as the same quit; Rex drops the record about 2 seconds after the process exits on its own. Check a pane with `rex block call -b "$REX_BLOCK" program_resume_records`. It needs Rex preview.25 or later.

### Recovery after a restart

`pinned` reopens the latest saved coordinator conversation in `~/rex-coord` with `--session`, so a boot or `pinned` run brings back the inbox instead of a blank one. It picks the newest plain session file there whose header names that directory, and never one with a task policy or process sidecar or one a task record owns. `pinned --new` starts a fresh conversation.

After a power loss or a Rex server restart, run `rex-recover` on the machine that lost its tasks. It runs `pinned`, waits up to 90 seconds for the coordinator to publish its start time and checks it runs in `~/rex-coord`, then sorts every retained task:

- running, by its recorded PID start time and command line
- unverifiable, stashed, finished, stopped, or owned by another live coordinator: left alone
- agent gone but its tab or checkout already runs a program other than a shell: left alone. Stop or stash the task in the coordinator; that closes the tab and ends the program
- agent gone: sent to the coordinator in one message

The coordinator reads the end of each conversation, tells you whether it had finished, was waiting on you, or was mid-work, and resumes only the tasks you name with `subagent_resume`, which runs its usual ownership, generation, policy and checkout checks. Nothing is resumed, relaunched, published or cleaned up on its own. Running it again does not start a second coordinator and does not resend the same list to the same coordinator. `rex-recover --dry-run` prints the plan and changes nothing.

### Two coordinators

A live coordinator fences only the task agents its own host supervises, which it lists in `~/.rex/tasks/coordinators/<pid>.json`. Every other task of the inbox, such as one whose agent is gone or one it only recorded, can be stopped, stashed, resumed and cleaned up from any coordinator in `~/rex-coord`, and a coordinator adopts the running agents nobody hosts when it starts. A coordinator that never published that file keeps all its tasks fenced.

For the agents another live coordinator still hosts, you can still ask any coordinator: `subagent_send`, `subagent_stop`, `rex_task_stash` and `worktree_remove` hand the request to that coordinator through the request inbox and report its answer, and command center requests for such a task are left for it to claim. A newer coordinator also says in one line at startup which tab hosts them. `/rex-takeover`, or `rex_task_takeover` when you ask for it, closes the older coordinator after one confirmation dialog and adopts its tasks. Task agents keep running in their own tabs. A task with no running agent stays retained for stop, stash or resume.

### Tidying up

`rex-tidy` prints what it would do and changes nothing; `rex-tidy --apply` does it. It is plain code and needs no coordinator:

- it retires a task when its recorded agent PID is proven gone and neither its tab nor its checkout runs a program
- it removes a checkout under `~/.rex/worktrees` when the branch it is on now has a merged PR, the tree is clean and every commit is in the PR head. This includes checkouts from the old directory layout that have no registry record. Pi logs are archived as cleanup does, the checkout goes to `~/.rex/trash`, and the branch and its commits stay
- everything else gets one `keep` line with the reason: an active or stashed task, a process in the checkout, uncommitted changes, commits the PR lacks, no PR, or an unmerged PR

It never forces, never deletes a branch and never touches dirty, unpushed, unmerged or running work.

### Tearing down a task from its own tab

Telling a task "clean this up" or "close this session" makes its agent call `rex_task_teardown` with a final report. You confirm in that tab; a request to clean up code, a finished task, review feedback or a sibling request never does this. The request goes through the request inbox to the coordinator that runs the agent, which stores the report in `~/.rex/teardowns/<task>.json` before stopping anything and answers the task. Once the task's turn ends, the coordinator stops the agent (closing only its tab), stops its `rex-run` dev servers and removes its checkout through `worktree_remove`, which archives the logs, when the checkout is the task's managed one, clean and fully pushed. Nothing is committed or pushed for a teardown: uncommitted or unpushed work, a refused removal or an agent that will not stop keeps the checkout and is named in the outcome. A task still working when the wait ends is left running, and a task that was resumed or relaunched since the request (a new agent generation) is not touched; both are rechecked right before the stop and each removal, and a blocked teardown can be asked for again. A checkout counts as the task's only when its exact path is registered to the task's durable ID, never by name or tab, so companion checkouts made with raw `git worktree` are named and kept. The coordinator posts one `rex_task_teardown` message with the outcome and the report, and hides the host's stop and completion notices for that task. A repeated request answers "already handed off" or "already torn down", and a coordinator reload finishes an interrupted teardown without running or posting it twice. Branches are always kept.

### Stashed tasks

Stashing sets a task aside without losing anything. `z` in the command center, or asking the coordinator to "stash X", calls `rex_task_stash`: it marks the task record in `~/.rex/tasks` as stashed and runs the normal `subagent_stop`, so the agent exits gracefully and its tab closes once the exit is confirmed. The Pi session, branch, checkout and uncommitted work stay; nothing is committed, pushed or removed. The task no longer holds an agent slot or a checkout lease. If the stop request fails, the stash mark is cleared again.

Resuming a stashed task (`u` or `enter` on its row, or "resume X") runs `subagent_resume` with its session file, the same path a crashed task uses. It reopens the saved session in a new tab of the repository session and takes the checkout lease back. It refuses while the old process is alive or unverifiable, while another task holds or uses the checkout, once the checkout is gone, or when the agent cap is full. Launching a new task under a stashed task's name is refused; resume it instead.

Stashing is not cleanup. Recovery after a coordinator restart never reconnects or relaunches a stashed task. `D` and merged-PR cleanup treat it like any other task and still need approval; removing its checkout clears the stash. A stashed task without a managed checkout, such as a dotfiles task, leaves the Stashed section only by being resumed.

Task Overview is disabled and its command-palette action is no longer loaded by `config/init.lua`. Task recovery, existing agents and session pinning remain enabled. `/rex-tasks` still shows the saved task list in Pi.

New or reloaded Pi sessions in Rex emit native idle, working, blocked, done and error indicators independently of both module switches. This covers the coordinator, managed task agents and ordinary Pi sessions. Questions and confirmation dialogs stay blocked until answered. An open overview still stops its own watchers when disabled; agents continue running.

Receipts prevent routine completion replay across restarts. If the coordinator dies between queuing a result and recording its receipt, recovery flags delivery as uncertain instead of blindly sending it again. A partially written dispatch is also held for inspection rather than retried. Transcript summaries read at most the last 128 KiB instead of scanning session history.

A failed command, unknown terminal status or unreachable Rex server is not proof of a crash. If supervision reports a crash while Pi remains alive, keep the task and investigate instead of launching a replacement.

The worktree operation lock (`~/.rex/worktree-operation.lock`) waits up to two minutes while another live operation holds it, instead of failing at once. Its `owner.json` records the PID, process start time, Rex session and creation time. A lock whose owner process is gone, or whose PID now belongs to a different process, is reclaimed automatically; a live owner's lock never is. Other operation locks are not removed automatically; verify their recorded owner has exited before arranging manual recovery. A failed launch retains its checkout and registry evidence rather than guessing that cleanup is safe.

The launcher does not restart a running coordinator or adopt its tasks behind its back. If multiple live coordinators use the same directory, it refuses to choose. Keep older coordinator sessions until their work is accounted for.

## Checks

```sh
cd ~/dotfiles/rex && npm test
node --experimental-strip-types --test ~/dotfiles/pi/agent/extensions/tests/git-interceptor.test.ts
```

Run `node ~/dotfiles/rex/test/live/package-live-test.mjs` for a model-free check that the coordinator's package configuration loads exactly one set of agent, PR and memory tools before and after `/reload`. It creates and closes only a disposable Rex session and retains its evidence under `~/.local/state/pi-rex-package-proof-*`.

Run `node ~/dotfiles/rex/test/live/recovery-live-test.mjs` for the model-free restart proof. It uses real Pi coordinator processes and a deterministic Node worker in disposable Rex sessions. It checks reconnection to the same PID, two automatic results, follow-up, native status, opening the overview and confirmed graceful stop. It closes its own sessions and retains the report under `~/.local/state/rex-recovery-proof`.

Run `node ~/dotfiles/rex/test/live/session-pins-live-test.mjs` before installing the production pin service, or with that service stopped. It uses an isolated pin file, creates only disposable test sessions, verifies native actions and event-driven ordering across a watcher restart, then closes those sessions and stops its test watchers. It preserves the relative order of existing sessions.

`test/live/live-test.mjs` runs in a dedicated Rex terminal with `REX_PROOF_DIR` set to a fresh report directory inside the home directory. It creates a disposable Git repository and managed worktree, receives three automatic results across a coordinator reload and a confirmed-stop checkout/terminal reuse, rejects duplicate acquisition, checks inventory, verifies dirty-cleanup refusal, then preserves and removes its own checkout. It uses the configured model preferences and incurs model usage. Reports contain the event transcript, diagnostics and `result.json`; no user task sessions are closed.
