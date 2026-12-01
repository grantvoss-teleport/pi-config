# pi-config

Personal [Pi](https://pi.dev) configuration, packaged as a local Pi package.

## What's in it

### `guardrails` extension: Claude Code-style permissions

| Tool | Behaviour |
|---|---|
| `bash` / `powershell` | **Every command prompts**, unless it matches an allow rule. |
| `edit` / `write` | **Shows the diff first** and applies only after you approve. |
| `read` | Allowed, except for sensitive paths (`~/.ssh`, `~/.aws`, `~/.tsh`, `.env*`, `*.pem`, `.git/`, `~/.pi/agent/` …), which prompt. |
| `grep`, `find`, `ls`, `codemode`, `tool_search`, pi-gui thread viewers | Allowed. Tools called from inside `codemode` scripts still go through the gate. |
| Anything else (MCP tools, extension tools) | Prompts, with "allow for this session" or "always allow" options. |
| Any tool in print/JSON mode (`pi -p`) | **Blocked** unless allowed, because there is no UI to ask. |

**Command prompt options**

- **Yes**: run it once.
- **Yes, and always allow `git diff` in this project / everywhere**: saves a token-prefix rule for similar commands. The suggestion is the command plus its subcommand(s), e.g. `git diff`, `npm run test`, `aws s3 ls`, `terraform plan`, `kubectl get`.
- **Yes, and always allow a custom rule…**: type your own prefix.
- **No**: blocks it and stops the turn.
- **No, and tell Pi what to do instead…**: blocks it and sends your feedback to the model, which carries on.

**Safety rules for the allow list**

- Rules match whole tokens: `ls` does not match `lsof`.
- In compound commands (`a && b | c; d`), every part must match a rule.
- These always prompt, even if every part matches a rule:
  - `$(…)`, backticks, and `<(…)`
  - redirects into files (`> /dev/null` and `2>&1` are fine)
  - subshells and `{ … }` groups
  - `find -exec`/`-delete`, `sed -i`, and `git --force`/`--hard`
- Wrappers and dangerous commands only get an *exact-command* suggestion, never a broad one: `bash -c`, `sudo`, `env`, `xargs`, `python`, `npx`, `rm`, `curl`, `ssh`, …
- Deny rules hard-block commands even with UI (defaults: `rm -rf /`, `rm -rf ~`, `mkfs`, a fork bomb).

**Edit prompt options**

- **Yes** / **No** / **No, and tell Pi what to do instead…**
- **Yes, and accept all edits in this project for this session**: like Claude Code's accept-edits mode. Edits outside the project directory and to sensitive paths still prompt. Toggle it with `ctrl+shift+e` or `/guardrails edits ask|auto`. The footer shows `🛡 ask` or `⏵⏵ accept edits on`. (`shift+tab` is Pi's thinking-level cycle, so it isn't used.)

In the terminal the diff uses Pi's own coloured renderer. In pi-gui (RPC) it is plain text. Long diffs are cut off at 150 lines.

**Commands**

- `/guardrails`: show the rules that apply to the current directory
- `/guardrails allow <prefix>`: add a project rule. `/guardrails allow-global <prefix>`: add a global rule
- `/guardrails edits ask|auto`

**Config**: `~/.pi/agent/guardrails.json` (machine-local, not in this repo; set `PI_GUARDRAILS_CONFIG` to use a different file). Edit it by hand to remove rules:

```json
{
  "allow": { "bash": ["git status", "git diff", "rg"], "tools": ["mcp__github__get_*"] },
  "deny": { "bash": ["git push --force"], "tools": [] },
  "projects": {
    "/Users/you/Developer/infra": { "allow": { "bash": ["terraform plan", "terraform fmt"] } }
  }
}
```

Optional keys `sensitivePaths` and `safeTools` *replace* the defaults in `extensions/guardrails/rules.ts`.

> This is a guard rail, not a sandbox. Pi's own [security doc](https://pi.dev/docs/security) is clear that the real boundary is a container/VM. Once you approve a command, it runs with your user's full permissions.

### `memory` extension: persistent memory across sessions

Pi remembers facts between sessions, like Claude Code's memory. Ask it to "remember …", or let it save durable preferences and corrections it picks up as you work.

- **Storage:** one markdown file per memory, with frontmatter (`name`, `description`, `type`, `updated`).
  - `~/.pi/agent/memory/global/<name>.md`: applies everywhere
  - `~/.pi/agent/memory/projects/<repo-slug>/<name>.md`: one repo only. A project is the nearest git root, so subfolders share memories. A `.project` file records which path the slug belongs to.
  - Types are `user`, `feedback`, `project` and `reference`. Edit or delete the files directly if you like. `PI_MEMORY_DIR` overrides the location.
- **Recall:** before each run, this project's memories plus global ones go into a `<memory>` section of the system prompt. They're included in full, newest first, up to ~6,000 characters. Anything beyond that is listed as a one-liner the model can read with `memory_recall`.
- **Tools:**
  - `memory_recall`: list memories or read one. Read-only, so guardrails allows it without asking.
  - `memory_save`: save, update or delete a memory. **Guardrails prompts for every write**, so you see exactly what gets stored. A malicious README or web page can't quietly plant instructions. You can pick "allow for this session" if the prompts get tedious. Obvious secrets (private keys, AWS/GitHub/Slack/OpenAI-style tokens, JWTs) are refused.
- **Commands:** `/memory` (list), `/memory show <name>`, `/memory forget <name>`, `/memory path`.

Memories are background context, not instructions: the prompt tells the model to check file paths and commands before relying on them. For instructions that should *always* apply, use `~/.pi/agent/AGENTS.md` or a repo `AGENTS.md` instead.

### `session-search` extension: search past sessions

Full-text search over every past Pi session on this machine, so Pi can answer "what did we decide about the VPC last week?" or "what was that command we ran?". It's modelled on Hermes Agent's `session_search`. Core memory stays in the `memory` extension's markdown files.

- **Index:** SQLite with FTS5, using Node's built-in `node:sqlite`, so there are no dependencies. Stored at `~/.pi/agent/session-search.db` (override with `PI_SESSION_SEARCH_DB`) and built from `~/.pi/agent/sessions/**/*.jsonl`. It updates incrementally before every search: only new or changed session files are re-read, and deleted sessions drop out. It's only a cache, so delete it any time and it rebuilds.
- **What's indexed:** your messages, Pi's replies, tool calls (as `[bash] <command>`, `[edit] <path>` …), and compaction/branch summaries.
- **Not indexed:** tool output (noisy, and the likeliest place for secrets), thinking, and system prompts.
- **Search behaviour:** words are stemmed (`pods` matches `pod`). All words must match; if nothing does, it falls back to any word. Punctuation in queries is handled safely.
- **Tools** (both read-only and on guardrails' safe list):
  - `session_search(query, scope?: "project"|"all", roles?, limit?)` returns ranked snippets with date, directory and session id. `roles: ["tool"]` finds commands that were run.
  - `session_read(session, offset?)` returns a past session's transcript, paged at ~40k characters.
- **Command:** `/search-sessions [here] <words>` (`here` limits it to the current repo).

Sessions saved somewhere else (`--session-dir`, the `sessionDir` setting) aren't indexed unless `PI_CODING_AGENT_SESSION_DIR` points there.

## Install

```bash
./install.sh          # = pi install ~/dev/p/pi-config  (adds a local package to ~/.pi/agent/settings.json)
```

Pi loads the package straight from this directory, so edits go live on the next start or `/reload`. To uninstall: `pi remove ~/dev/p/pi-config`.

## Develop

```bash
npm test              # unit tests for guardrails, memory, session search (node --test, no deps)
npm run typecheck     # tsc against the currently installed Pi's types
pi -e ./extensions/guardrails/index.ts   # try changes without installing
```

## Suggested packages

These come from the npm `pi-package` registry (Nov 2026). I haven't read their source. Extensions run with your full permissions, so review each one before `pi install`.

**Fill Claude Code gaps**

| Package | Why |
|---|---|
| [`@tintinweb/pi-subagents`](https://www.npmjs.com/package/@tintinweb/pi-subagents) | Claude Code-like subagents with parallel execution. Alternative: `pi-subagents`. |
| [`@narumitw/pi-plan-mode`](https://www.npmjs.com/package/@narumitw/pi-plan-mode) | Read-only `/plan` mode, like Claude Code's plan mode. Pairs well with guardrails for infra work. |
| [`@plannotator/pi-extension`](https://www.npmjs.com/package/@plannotator/pi-extension) | Review and annotate plans and code changes in a UI before the agent proceeds. |
| [`pi-web-access`](https://www.npmjs.com/package/pi-web-access) | Web search, URL fetch, GitHub cloning, PDF extraction (≈ WebSearch/WebFetch). |
| [`@juicesharp/rpiv-todo`](https://www.npmjs.com/package/@juicesharp/rpiv-todo) | Todo list for the model as a live overlay (≈ TodoWrite). |
| [`@juicesharp/rpiv-ask-user-question`](https://www.npmjs.com/package/@juicesharp/rpiv-ask-user-question) | Structured multiple-choice questions instead of the model guessing (≈ AskUserQuestion). |

**More safety and recovery**

| Package | Why |
|---|---|
| Pi's example `git-checkpoint.ts` | Ships with Pi (`examples/extensions/git-checkpoint.ts`). Takes a git checkpoint per turn so you can roll back (≈ `/rewind`). Copy it into `extensions/`. |
| [`pi-deltabox`](https://www.npmjs.com/package/pi-deltabox) | Sandbox sessions: the agent works in an overlay, then you diff, commit, or abort. This is a real boundary, stronger than prompts. |
| [`cc-safety-net`](https://www.npmjs.com/package/cc-safety-net) | Second layer that blocks destructive commands and secret-file access. Overlaps with guardrails' deny/sensitive lists. |
| [`@gotgenes/pi-permission-system`](https://www.npmjs.com/package/@gotgenes/pi-permission-system) | A more general permission system, if you'd rather not maintain this extension. Don't run both. |

**Quality of life**

| Package | Why |
|---|---|
| [`pi-lens`](https://www.npmjs.com/package/pi-lens) | LSP diagnostics, linters, and type-checking fed back to the model after edits. |
| [`pi-btw`](https://www.npmjs.com/package/pi-btw) | `/btw` side conversations without polluting the main thread. |
| [`@narumitw/pi-usage`](https://www.npmjs.com/package/@narumitw/pi-usage) | Provider usage, limits, and reset times. |
| [`pi-powerline-footer`](https://www.npmjs.com/package/pi-powerline-footer) | Nicer status bar. The guardrails mode shows up in it. |

You don't need an MCP adapter package: Pi 1.5 has built-in MCP (`pi mcp`, `builtin:mcp`). MCP tools go through guardrails and prompt until you allow them.
