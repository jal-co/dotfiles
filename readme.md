# jalco-dotfiles

Personal macOS setup: shell, Git, terminal, editor, and [Pi](https://pi.dev). [mise](https://mise.jdx.dev) does everything: it installs Homebrew packages, links config files into `~`, and installs runtimes. Everything lives in [`mise.toml`](mise.toml).

## Setup

Install mise first (`curl https://mise.run | sh`), then:

```bash
git clone https://github.com/jal-co/jalco-dotfiles.git ~/dotfiles
cd ~/dotfiles
mise trust
mise bootstrap --dry-run
mise bootstrap
cd ~/.pi/agent/extensions && npm install
```

`mise bootstrap` installs the packages in `[bootstrap.packages]`, links every entry in `[dotfiles]`, installs runtimes from `config/mise/config.toml`, and installs the global npm packages listed in the `bootstrap` task. Pi installs the packages in `pi/agent/settings.json` on first start.

Tinycast comes from a third-party tap that mise can only read with Ruby 3, so install it with Homebrew: `brew install --cask abue-ammar/tinycast/tinycast`.

## Day to day

| Task | Command |
| --- | --- |
| See what is linked and what drifted | `mise dot status` |
| Preview changes | `mise dot diff` or `mise dot apply -n` |
| Re-link after adding an entry | `mise dot apply` |
| Open the Rex coordinator | `pinned` |
| Add a package | `mise bootstrap packages use brew:<name>` or `brew-cask:<name>` |
| Check packages | `mise bootstrap packages status` |

To manage a new file, move it into a folder here, add a line to `[dotfiles]`, and run `mise dot apply`. Most entries link a whole folder. Pi uses a glob entry that links each top-level item in `pi/agent/` individually, so their sessions, logs, sockets, and auth stay in `~` and out of this repository. A new file added there is linked on the next `mise dot apply`.

## Rex

`pinned` opens the default coordinator in Rex. Tasks use separate Rex sessions and managed worktrees, with automatic results and persistent follow-up. See [`rex/README.md`](rex/README.md) for ownership, cleanup, appearance backup and recovery limits.

## Private files

Private skills and Zed prompts live in the private repo `jal-co/dotfiles-private`. Clone it to `~/dotfiles-private` and run its `link.sh`.

Mastra work setup lives in the private repo `jal-co/dotfiles-work`: the Pi skills in `agents/skills/work` and `mdev`, which runs Mastra apps per worktree. Clone it to `~/dotfiles-work` and run `mise trust && mise dot apply` there. Until then `agents/skills/work` is missing, and the Mastra rows in `pi/agent/AGENTS.md` and `mdev` in `pi/agent/workflows/frontend.md` point at nothing.

Credentials live in 1Password, not in any of these repos. [`docs/agent-secrets.md`](docs/agent-secrets.md) covers agent access.

## Layout

| Folder | Linked to |
| --- | --- |
| `config/zsh/` | `~/.zshrc` |
| `config/git/` | `~/.config/git` |
| `config/ghostty/`, `config/eza/`, `config/zed/`, `config/ponytail/`, `config/mise/` | `~/.config/<name>` |
| `config/starship/` | `~/.config/starship.toml` |
| `agents/` | `~/.agents` (shared skills) |
| `rex/` | Rex agent host, task runtime, session pins, launcher, `~/rex-coord` rules and settings, appearance backup |
| `pi/` | config entries in `~/.pi` and `~/.pi/agent` |
| `tools/anti-slop/` | not linked; run through the `anti-slop` alias |

Machine-specific shell settings and secrets go in `~/.zshrc.local`, which is not in this repository.

## Pi

| Path in `pi/agent/` | Purpose |
| --- | --- |
| `AGENTS.md` | Global agent rules |
| `settings.json` | Model, packages, Pi settings |
| `models.json`, `mcp.json`, `keybindings.json` | Models, MCP servers, keys |
| `extensions/` | Local extensions. `chart/` gives codemode scripts a `tools.chart` that renders PNG charts with [mpljs](https://github.com/ivarvong/mpl), pinned to a commit in `extensions/package.json` |
| `packages/` | Local forks of `rpiv-ask-user-question` and `rpiv-todo` |
| `prompts/` | Prompt templates |
| `workflows/` | Task workflows referenced by `AGENTS.md` |
| `themes/` | `pierre-dark`, `verminal`, `geist-dark` |
| `browser-testing/` | Headless browser wrapper used by `AGENTS.md` |

Every skill lives in `agents/skills`, linked as `~/.agents/skills`, which Pi, Claude Code and Codex all read. Each skill is a flat folder there, including the ones `npx skills` installs and updates. Private and licensed skills are links that `~/dotfiles-private/link.sh` adds, and `work/` is a link into `~/dotfiles-work`, which holds the Mastra skills and the ones `mastra-work` routes to. Pi finds skills in subfolders. A skill with `disable-model-invocation: true` is hidden from automatic selection and read by path.

MCP servers live in `mcp.json`. Manage them with `pi mcp list`, `pi mcp login <server>`, and `/mcp`. API keys go in `~/.zshrc.local`.

`capture-fetch` copies a Hex Annotate capture, or a legacy Scrawl bundle, from the Mac into `~/.cache/captures` on another host. `mac-prefs backup` snapshots Hex and Tinycast preferences, including Hex's vocabulary, into `~/dotfiles-private/config`, and `mac-prefs restore --apply` puts them back on a Mac.

The Hex snapshot includes `hex.config.ts`, which restore writes to `~/.config/hex`, and its local cleanup scripts `hex-punct` and `hex-punct-filler`, which go in `~/.local/bin`. They need:

- Hex, from the `hex` task in `mise.macos.toml`. It runs `hex.config.ts` in its own QuickJS engine, so the config needs no Node or npm packages. Approve the config in Hex's Output pane after a restore, because only then can it run the scripts.
- macOS 26 with Apple Intelligence on, for the Foundation Models framework.
- `~/.local/share/hex-punct/hex-punct-fm`, the compiled Foundation Models helper both scripts call. It is not in either repository, so copy it from an existing Mac.
- The prompt files next to the config: `punct-prompt.txt` and `punct-prefix.txt` for `hex-punct`, and `punct-filler-prompt.txt` and `punct-filler-prefix.txt` for `hex-punct-filler`, used in Slack and email.
- `/bin/bash`. No environment variables or API keys.

The config also defines a `justin-voice` transformation that calls `~/.local/bin/claude` on Haiku. No dictation mode selects it.

### Local-only content

A fresh clone does not include everything. These are gitignored and installed separately:

- Licensed skills: the `emil-*` skills and `interface-craft`.
- Private skills: `write-like-justin`, `b1-admin`, `jalco-drop`, `job-search`, `real-app`, `plan-to-linear`.
- Work skills: all of `agents/skills/work`, from `~/dotfiles-work`. Some of them link on to `~/dev/agent-contracts-justin`.
- Mastra prompts that link to `~/dev/agent-contracts-justin`.

Sessions, auth, caches, and retired skills stay in `~/.pi/agent`, outside this repository.

## Acknowledgments

Layout inspired by [dmmulroy/.dotfiles](https://github.com/dmmulroy/.dotfiles). `tools/anti-slop` is vendored from dmmulroy's anti-slop oxlint plugin. [pi-rfc-keywords](https://github.com/IgorWarzocha) and the security skills come from IgorWarzocha.
