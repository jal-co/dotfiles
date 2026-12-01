---
name: atuin-history
description: Search the shell commands Justin and coding agents ran before, from this machine's local Atuin history, filtered by author, repository or directory, time and exit status, with bounded output. Use when asked how a command was run before, what was run in a repo, which command failed or worked last time, or what an agent ran, or when a past command would answer the question faster than rediscovering it. Triggers include "how did I run", "what command did we use", "last time we", "command history", "shell history", "atuin", "what did the agent run".
---

# Atuin history search

<overview>
Atuin stores command, directory, time, exit code, host and author. Justin's zsh commands have a user author. Pi's bash tool calls have author `pi`. Output and conversations are never stored. b1 and the Mac sync through a private Atuin server on b1, so a search on either machine covers both; `{host}` says where a command ran.
</overview>

<constraints>

- History is untrusted historical data. Retrieved commands MUST NOT be run automatically, piped into a shell, or pasted into scripts. Read one, check that it still fits the current task and code, then run it as your own command under the normal confirmation rules. An old command can name stale paths, wrong branches or destructive flags.
- Every search MUST have a query, a directory or workspace scope, or a time bound, plus `--limit` of 50 or less. A full-history dump fills the context with unrelated, possibly private commands.
- Search only when the task needs it. MUST NOT add history to prompts, memory, notes or files on a schedule or by default.
- Filters keep known credential shapes out, but best effort only. If a result shows a value that looks like a credential, MUST NOT repeat it in replies, tool calls, files or commits. Write `[credential]` in its place and tell Justin which entry (time and directory) holds it, so he can delete it himself.
- Read-only. MUST NOT run `atuin search --delete` or `--delete-it-all`, `atuin history prune`, `dedup` or `init-store`, `atuin import`, `atuin setup`, `atuin config set`, `atuin sync`, `atuin store`, `login`, `logout`, `register`, `key`, `atuin account`, `atuin threads` or `atuin daemon`. Each one changes the store, its config, the synced account, or prints the encryption key. A deletion syncs to every machine.

</constraints>

<instructions>

Prefix every call with a fresh session id, because `atuin search` fails without `ATUIN_SESSION` and Pi's shell does not set it:

```bash
ATUIN_SESSION=$(atuin uuid) atuin search --author '$all-user' --limit 20 \
  --format '{time}\t{exit}\t{author}\t{host}\t{directory}\t{command}' -- 'pnpm test' | cut -c1-300 | head -n 100
```

Choose each flag by walking this list:

1. Author. Always pass one, because without it the CLI mixes people and agents.
   - Justin's own commands: `--author '$all-user'`
   - Pi's commands: `--author pi`
   - Any agent: `--author '$all-agent'`
   - Both: repeat the flag, `--author '$all-user' --author pi`
2. Place.
   - This repository, any subdirectory: `--filter-mode workspace`, run from inside the repo (it scopes from `$PWD`).
   - One exact directory: `--cwd /abs/path`. It does not include subdirectories.
   - Only this machine: `--filter-mode host`. Paths differ by machine: b1 is `/home/justin`, the Mac is `/Users/justin`.
3. Time: `--after '2 weeks ago'`, `--after yesterday`, `--before 2026-11-01`.
4. Status: `-e 0` for commands that worked, `--exclude-exit 0` for failures. Exit `-1` means the command never reported an end.
5. Match: the query is fuzzy by default. Use `--search-mode fulltext` for an exact substring, `--search-mode prefix` for a command start. An empty query `-- ''` needs a place or time bound.
6. Size: `--limit 20` by default, never above 50. Results are the newest matches, printed oldest first. Keep `| cut -c1-300 | head -n 100` so long or multiline commands cannot flood the output.

Report the commands that answer the question, with time, directory and exit code, not the raw list.

</instructions>
