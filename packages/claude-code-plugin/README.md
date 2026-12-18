# TaskGraph plugin for Claude Code

Slash commands, two agents and two skills that plan, track and work the
tasks in a project's `.taskgraph/tasks/tasks.json` through the `taskgraph`
CLI (`npm install -g taskgraph-ai`). `/taskgraph:help` lists the commands.

The plugin ships Markdown only: no hooks, scripts, settings or MCP server.
It never turns permission prompts off, and each `taskgraph` command it runs
goes through Claude Code's usual Bash prompt.

## Commands that start a second Claude Code

The CLI runs its AI through Claude Code. These commands start one Claude Code
session for the AI step and return its answer to the CLI:

| Slash command                   | Tools the session gets  |
| ------------------------------- | ----------------------- |
| `/taskgraph:parse-prd`          | `Read`, `Grep`, `Glob`  |
| `/taskgraph:expand`             | `Read`, `Grep`, `Glob`  |
| `/taskgraph:analyze-complexity` | `Read`, `Grep`, `Glob`  |
| `/taskgraph:update`             | `Read`, `Grep`, `Glob`  |
| `/taskgraph:add-task`           | `Read`, `Grep`, `Glob`  |
| any of them with `research`     | `WebSearch`, `WebFetch` |

If the model for a command's role fails, the CLI retries with the next role's
model and that role's tools, so a call can end up with either set.

The session runs in Claude Code's `dontAsk` permission mode, so any tool not
in its set is refused rather than asked about. It loads no user settings,
hooks, CLAUDE.md or MCP servers, and has no Bash. The file tools are confined
to the project folder. It changes no files itself: the CLI writes the tasks it
returns.
