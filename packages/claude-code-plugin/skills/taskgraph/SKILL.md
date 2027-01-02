---
name: taskgraph
description: Track and plan work with TaskGraph in a project that has a .taskgraph/ folder. Use when the user asks what to work on next, what's in progress or left to do, why a task is blocked, to plan, size or break down work, to add, change or close a task, about task dependencies, tags or TaskGraph's models, or names a task ID like 3 or 3.2.
---

# TaskGraph

This project tracks its work in TaskGraph. Check that `.taskgraph/` exists in the project root; if it doesn't, this skill doesn't apply.

Start with `taskgraph list --status=in-progress`. If a task is in progress, `taskgraph show <id>` gives its done-when criteria and notes; if none is, `taskgraph next` gives the next ready one.

When the user approves a plan:

- Save a plan with several separate parts as tasks before building it: `taskgraph add-task --help`. The help shows how to add them all from one JSON file; write that file with the Write tool. Give each part its own task with 2-5 acceptance criteria, make it depend only on the parts it needs, and put the decisions behind it in its details. If the help shows no such option, add the parts one at a time with `--title`, `-d`, `--ac` and `--dependencies`.
- Build a plan that is one change, or that fits easily in this session, without adding tasks. If the plan is for a task you already have, log it there as a note instead.

While working a task:

1. Claim a task before you start it: `taskgraph set-status --id=<id> --status=in-progress`.
2. Log what you did and decided as you go: `taskgraph note <id> '<what you did or decided>'`.
3. File work you find as a new task instead of doing it now: `taskgraph add-task --title='<title>' -d '<what>' --discovered-from=<id>`.
4. Run the tests, check off each criterion that holds, then close it: `taskgraph set-status --id=<id> --check=<n> --status=done`.
5. Commit with the task ID in the message: `git commit -m '<type>: <change> [task <id>]'`.

For what the user asked:

- What next: `taskgraph next`, then `taskgraph show <id>` for its details.
- What's left: `taskgraph list --status=pending` (or `--status=in-progress`, `--tag=<tag>`).
- Plan from a spec: `taskgraph parse-prd <file>`, then `taskgraph expand <id>` for a task too big to do in one go.
- New work: `taskgraph add-task --title='<title>' -d '<what and why>'` (no AI call).
- Start a task: `taskgraph set-status --id=<id> --status=in-progress`.
- Build what's ready, several tasks at once: run `/taskgraph:build`, which hands each ready task to a subagent.
- Log progress: `taskgraph note <id> '<what you did or decided>'`.
- Finish: check its criteria, then `taskgraph set-status --id=<id> --status=done`.
- Why blocked, or the whole graph: `taskgraph why <id>`, `taskgraph graph`.
- Change a task: `taskgraph update <id> --prompt='<change>'`.
- Size the work: `taskgraph analyze-complexity`, then `taskgraph expand --all`.
- Dependencies look wrong: `taskgraph fix-dependencies --check`, then `taskgraph fix-dependencies`.
- Separate task lists: `taskgraph tags`, `taskgraph tags add <name>`, `taskgraph tags use <name>`.
- Models: `taskgraph models --set-main <opus|sonnet|haiku>` (also `--set-research`, `--set-fallback`).
- Anything else: `taskgraph --help` lists every command.

Put free text (a prompt, a note) in single quotes and write any `'` in it as `'\''`. In double quotes the shell runs backticks and `$(...)` in the text.

Change tasks through these commands, not by editing `.taskgraph/tasks/tasks.json`. `taskgraph <command> --help` lists a command's flags.
