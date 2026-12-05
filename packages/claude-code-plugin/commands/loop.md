---
description: "TaskGraph: have Claude Code work through the tasks one after another, committing after each."
argument-hint: "[runs] [task-id] [preset] [parallel <n>] [sandbox]"
---

Run `taskgraph loop`: Claude Code finishes one ready task per session, marking it done and committing it, then a fresh session takes the next. Stopped, it picks up where it left off.

Usage: `/taskgraph:loop [runs] [task-id] [preset] [parallel <n>] [sandbox]`

Arguments: $ARGUMENTS

1. Build the command from the arguments, using numbers and IDs only when they are digits and dots:
   - a number on its own → `--iterations=<n>`, the most runs
   - a task ID (`5`, `5.2`) → `--id=<id>`, work that task instead of the next one
   - a preset name (`default`, `tdd`, `test-coverage`, `linting`, `duplication`, `entropy`) → `--prompt=<preset>`
   - `parallel <n>` → `--parallel=<n>` (1-16), each ready task in its own git worktree and branch. It runs alone: `loop` refuses it with a number, a task ID, a preset or `sandbox`, so if the arguments mix them, ask which the user wants
   - `sandbox` → `--sandbox`: each run is a Claude Code session in a Docker sandbox that works without asking inside the container, with this project mounted, and commits its work. Say that to the user. The first sandbox run needs a sign-in that can't happen from here: if the command stops to ask for one, have the user run it once in their own terminal.

   ```bash
   taskgraph loop --iterations=<n>
   ```

2. Without `sandbox`, don't run it from here. Give the user the command to run in their own terminal, where `loop` asks before Claude Code works without permission prompts (unless they already allowed it for this project), and say that adding `sandbox` runs it from here in Docker instead (not with `parallel`). Stop there.
3. With `sandbox`: a run takes minutes per task and can work many tasks, so run the command in the background and tell the user it started. The user can run the same command in their own terminal instead, to watch each run.
4. When it finishes, show the summary it printed: each task it worked and its status. Then suggest `/taskgraph:list` to see where the plan stands.
