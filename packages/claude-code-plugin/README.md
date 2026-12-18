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

The file tools are confined to the project folder. The session gets no other
tool, no MCP server and no Bash, and it changes no files itself: the CLI
writes the tasks it returns.
