---
description: "TaskGraph: plan a PRD into tasks and have Claude Code build them. Use to build a whole PRD in one step."
argument-hint: "<prd-file> [sandbox]"
---

Run `taskgraph go`: it sets up TaskGraph if this folder isn't a project yet, plans the PRD into tasks, then runs `taskgraph loop`, where Claude Code finishes one ready task per session, marking it done and committing it. Run again, it adds tasks only for PRD sections that are new and picks up where it left off.

Usage: `/taskgraph:go <prd-file> [sandbox]`

Arguments: $ARGUMENTS (PRD file path, then optionally `sandbox`)

1. Take the PRD path from the arguments; with none, ask which file. Check that the file exists (Read or Glob) before anything else. If it doesn't, say so and stop: don't pick another file and don't write one. The user writes the PRD first, for example in `.taskgraph/docs/prd.md`.
2. Build the command with the path in single quotes, writing any `'` in it as `'\''`:

   ```bash
   taskgraph go '<prd-file>'
   ```

   `sandbox` → `--sandbox`: each run is a Claude Code session in a Docker sandbox that works without asking inside the container, with this project mounted, and commits its work. Say that to the user. The first sandbox run needs a sign-in that can't happen from here: if the command stops to ask for one, have the user run it once in their own terminal.
3. Without `sandbox`, don't run it from here. Give the user the command to run in their own terminal, where `go` asks before Claude Code works without permission prompts (unless they already allowed it for this project), and say that `/taskgraph:go <prd-file> sandbox` runs it from here in Docker instead. Stop there.
4. With `sandbox`: planning takes a minute or two and a run takes minutes per task, so run the command in the background and tell the user it started. The user can run the same command in their own terminal instead, to watch each run.
5. When it finishes, show what it printed: the tasks it planned, then the summary of each task it worked and its status. If a step failed, show its error and stop; the later steps didn't run. Then suggest `/taskgraph:list` to see where the plan stands.
