---
description: "TaskGraph: set up TaskGraph in this project. Use to start tracking work."
argument-hint: "[--quick] [prd-file]"
---

Check that the `taskgraph` CLI is installed, then set up TaskGraph in this project.

Usage: `/taskgraph:init [--quick] [prd-file]`

Arguments: $ARGUMENTS

1. Check that the CLI is installed:

   ```bash
   taskgraph --version
   ```

   If it isn't, stop. Tell the user the plugin needs the `taskgraph` CLI, which they install themselves (see the plugin README), and don't install anything yourself.

2. `taskgraph init` without `-y` asks questions in the terminal, which can't be answered from here, so always pass `-y` and turn the user's answers into flags.

   With `--quick`, `quick` or `-y`, ask nothing and run:

   ```bash
   taskgraph init -y
   ```

   Without it, first ask the user whether to commit the task files to Git, and, when `git rev-parse --is-inside-work-tree` fails, whether to start a Git repository here (`-y` alone runs `git init`). Then run `taskgraph init -y` with `--git-tasks` or `--no-git-tasks`, and `--git` or `--no-git` when you asked about the repository.

   If it stops because this folder is inside another TaskGraph project, show the user its message and ask which project they want: the one it names, or a separate one here. Run the command it gives for a separate project (with `-y` and the same flags) only if they choose that.
3. Show the output unchanged in a code block.
4. Without `--quick`, also check the rest of the setup:

   ```bash
   taskgraph doctor
   ```

   It prints a line per check (Node, Claude Code and its sign-in, the project, its data files and tasks, this plugin) and the fix under each `✗`. Pass on the fixes for Node, Claude Code and the project; leave out any fix that installs a plugin or server. TaskGraph runs its AI through Claude Code, so no API keys are needed.
5. If the arguments name a PRD file, go on with `/taskgraph:parse-prd <prd-file>`. Otherwise suggest `/taskgraph:parse-prd <prd-file>` to plan a PRD into tasks, or `/taskgraph:add-task` to add a first task.
