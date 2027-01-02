---
description: "TaskGraph: build every ready task, side by side with subagents. Use when the user wants the plan built."
argument-hint: "[task-ids]"
---

# Build the ready tasks

Build the tasks that are ready, several at once with subagents, until none is
left. You run the plan: subagents write code, and only you change task status
and commit.

Arguments: $ARGUMENTS (task IDs such as `3` or `3,5`). With IDs, build only
those. Put an ID into the commands below only when it is digits and dots;
otherwise ask the user for the task ID. With no IDs, build every ready task,
then the ones that become ready.

## 1. Pick the round

```bash
taskgraph list --ready --status pending
```

This leaves out tasks someone already started. If nothing is ready, run
`taskgraph graph`, say what is in the way, and stop.

Read each candidate with `taskgraph show <id>`. Then choose the tasks for this
round:

- Put tasks side by side only when they change different files. Judge from the
  files they list and from the code. At most eight at a time.
- A file that several tasks need a line in (a command registry, an index,
  `package.json`) doesn't rule them out. Tell each subagent to leave that file
  alone and report the lines it needs, and add them yourself in step 4.
- When two tasks change the same code, build the one that unblocks more first.
- A task with subtasks goes to one subagent, which does its subtasks in order.
- For one small task, skip the subagent and build it yourself.

Leave uncommitted changes the user made before this alone and out of your
commits. When a task needs the same files, ask first.

Tell the user the round in one line, such as
`Building 3, 4 and 6 side by side; 5 waits for 3`.

## 2. Claim them

```bash
taskgraph set-status --id=<id>,<id> --status=in-progress
```

## 3. Start the subagents

Start one `task-executor` agent (`taskgraph:task-executor`) per task, all in the
same message so they run at the same time. They share this checkout, so don't
ask for worktrees: a worktree starts from the remote's default branch and would
miss the work you haven't pushed. Give each one:

- the task ID, and that `taskgraph show <id>` has its criteria
- the files it may change, and the shared files to leave to you
- how this project runs its tests, so it runs only the ones for its own files
- that you own the task status and the commits, so it changes neither
- to report back: the files it changed, the lines you need to add to shared
  files, and for each numbered criterion whether it holds, with the test or
  command that shows it

Wait for all of them before going on.

## 4. Put the round together

1. Add the lines the subagents asked for in shared files.
2. Run the project's build and full tests once for the whole round. Fix what
   broke. When a fix belongs to one task, and is more than a few lines, send it
   back to that task's subagent.
3. Close the tasks one at a time. Do all of this for one before the next, so
   each commit holds its own task's status:

   ```bash
   taskgraph note <id> '<what was built and decided>'
   taskgraph set-status --id=<id> --check <n>,<n>
   taskgraph set-status --id=<id> --status=done
   git add <its files> .taskgraph/tasks/tasks.json
   git commit -m '<type>: <change> [task <id>]'
   ```

   Keep the note in single quotes, and write any `'` inside it as `'\''`. Check
   only the criteria whose evidence you can see holds. `set-status` refuses
   `done` while one is unchecked. Never pass `--force` unless the user says so.
   Commit shared files with the task that needed them most.

Two kinds of task don't close:

- **Built, but a criterion can't be checked here** (it needs a tool, an account
  or a person you don't have): set it to `review`, and note which criterion is
  open and how to check it. Commit it. Later rounds may build on it.
- **Not finished:** set it to `blocked`, note why, and go on with the tasks that
  don't depend on it. Don't try the same task more than twice.

## 5. Next round

Go back to step 1 and run its command again: closing tasks changes what's ready.
Tasks that wait only for ones you set to `review` don't show up there, so add
those yourself. Stop when the tasks you were given are built or nothing is left
to start.

End with the tasks that were closed, what to check for each one in `review`, any
left unfinished and why, and what `taskgraph next` suggests.
