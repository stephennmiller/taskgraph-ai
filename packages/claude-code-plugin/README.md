# TaskGraph plugin for Claude Code

Slash commands, two agents and two skills that plan, track and work the
tasks in a project's `.taskgraph/tasks/tasks.json` through the `taskgraph`
CLI. `/taskgraph:help` lists the commands.

## Requirements

The plugin runs the `taskgraph` CLI, published on npm as
[`taskgraph-ai`](https://www.npmjs.com/package/taskgraph-ai) from this
repository by the plugin's author. Install it yourself before using the
plugin; the plugin never installs it.

The plugin ships Markdown only: no hooks, scripts, settings or MCP server.
It never turns permission prompts off, and each `taskgraph` command it runs
goes through Claude Code's usual Bash prompt.

## Commands that start a second Claude Code

The CLI runs its AI through Claude Code. These commands start one Claude Code
session for the AI step and return its answer to the CLI:

| Slash command                   | Tools the session gets |
| ------------------------------- | ---------------------- |
| `/taskgraph:parse-prd`          | `Read`, `Grep`, `Glob` |
| `/taskgraph:expand`             | `Read`, `Grep`, `Glob` |
| `/taskgraph:analyze-complexity` | `Read`, `Grep`, `Glob` |
| `/taskgraph:update`             | `Read`, `Grep`, `Glob` |
| `/taskgraph:add-task`           | `Read`, `Grep`, `Glob` |

If the main and fallback models both fail, the CLI retries once with the
research model, whose session gets `WebSearch` and `WebFetch` instead.

The session runs in Claude Code's `dontAsk` permission mode, so any tool not
in its set is refused rather than asked about. It loads no user settings,
hooks, CLAUDE.md or MCP servers, and has no Bash. The file tools are confined
to the project folder. It changes no files itself: the CLI writes the tasks it
returns.
