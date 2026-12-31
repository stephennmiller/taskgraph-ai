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

Then, in Claude Code, run `/plugin` and pick `taskgraph`, or type
`/plugin install taskgraph --marketplace stephennmiller/taskgraph-ai`.

## Try it

Run `taskgraph init` in your project once, then ask Claude:

1. **Plan a feature.** "Turn docs/prd.md into tasks and show me the order to
   build them in." Claude runs `taskgraph parse-prd docs/prd.md`, then
   `taskgraph graph`.
2. **Pick up where you left off.** "What should I work on next?" Claude shows
   the task in progress, or the next one whose dependencies are done, with
   its done-when criteria.
3. **Finish a task.** "Task 3 is built. Check its criteria and close it."
   Claude runs your tests, checks off each criterion that holds and sets the
   task to done. TaskGraph refuses while one is still unchecked.
4. **Find what is in the way.** "Why can't I start task 7?" Claude runs
   `taskgraph why 7` and names the tasks to finish first.

## Troubleshooting

- **`taskgraph: command not found`**: install the CLI, then open a new
  terminal and restart Claude Code.
- **`No TaskGraph project`**: run `taskgraph init` in the project's root
  folder.
- **`Claude Code isn't signed in`**: run `claude auth login`, then try again.
- **`has a git merge conflict`**: run the commands the message gives. They
  redo the merge task by task.
- **`permission denied`**: give your user write access to `.taskgraph/`.
- **Anything else**: run `taskgraph doctor`. It checks the setup and prints a
  fix for each problem.

Still stuck? [Open an issue](https://github.com/stephennmiller/taskgraph-ai/issues).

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

The session runs in Claude Code's plan mode, so it can read but never edit or
run anything, and any tool not in its set is refused rather than asked about.
It only reads files and sends nothing off the machine, so it loads no user
settings, hooks, CLAUDE.md or MCP servers. The file tools are confined to the
project folder. The CLI writes the tasks it returns; the session changes no
files itself. A failed call retries with your fallback model, never with the
research model.
