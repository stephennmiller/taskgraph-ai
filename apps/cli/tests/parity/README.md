# Build comparison

`compare-builds.mjs` runs one scenario of CLI commands against two builds and
reports where they differ: exit codes, the files in `.taskgraph/`, and,
optionally, what a command printed. It is the gate for moving the older
scripts into `@tm/core`: the same commands before and after a change should
leave the same files.

```bash
node apps/cli/tests/parity/compare-builds.mjs \
  --a "node $PWD/dist/taskgraph.js" \
  --b "npx -y -p taskgraph-ai@0.54.12 taskgraph" \
  [--scenario apps/cli/tests/parity/scenarios/basic.json]
```

A build is a shell command that runs the CLI. Paths in it must be absolute,
because it runs inside a temporary project. `--timeout <ms>` sets the limit for
each command (60 seconds; the first `init` gets 5 minutes, because `npx` may
download the package).

Exit code: 0 no differences and every step exited as expected; 1 differences,
or a step that did not exit as expected; 2 bad usage, a malformed scenario, or
a build that cannot run.

## Comparing a change with the code before it

For a migration PR, compare the branch with `main`, not with a release, so the
only differences are the PR's own:

```bash
git worktree add ../taskgraph-base origin/main
(cd ../taskgraph-base && npm ci && npm run build)
node apps/cli/tests/parity/compare-builds.mjs \
  --a "node $PWD/../taskgraph-base/dist/taskgraph.js" \
  --b "node $PWD/dist/taskgraph.js"
```

Run every scenario below. Expect no differences.

## In CI

The `Parity` job in `.github/workflows/ci.yml` runs this comparison on a pull
request. It builds the target branch's commit, then runs every scenario below
with the target branch as build A and the pull request as build B.

- **When it runs:** when the pull request changes anything that goes into the
  two builds or the comparison: the code bundled into `dist/` (`scripts/`,
  `src/`, the `src/` of `@tm/core`, `@tm/profiles` and
  `@tm/cli`), `assets/` (what `init` copies), the build config, the
  `package.json` of the root or of a bundled package, `package-lock.json`,
  this folder, `.github/scripts/run-parity.sh` or `ci.yml`. The patterns are in
  `.github/scripts/parity-paths.txt`, one `grep -E` pattern per line;
  `apps/cli/tests/integration/parity-paths.test.ts` checks them. The
  `Parity changes` job matches the changed files against them and `Parity` is
  skipped when none match (docs and test-only changes). It runs alongside
  `Test`, so it adds no time to that job.
- **Where to read it:** the job summary has one row per scenario, and the first
  60 lines of each report that differs. The full reports are in the
  `parity-reports` artifact (kept for 7 days).
- **It does not fail the pull request on a difference.** A pull request that
  fixes a bug is meant to differ, and a difference is a prompt to read it, not
  a verdict. The job fails only when a scenario cannot run (exit 2): a broken
  scenario, or a build that cannot run `init`. It is not a required check.
- **To run the same thing locally:** build both trees, then
  `.github/scripts/run-parity.sh <base-root> <head-root> <reports-dir>`. Each
  root is a checkout with a built `dist/`; the scenarios and the tool come from
  the head root. A fourth argument names another folder of scenarios.

## Scenarios

| File                             | What it covers                                                                                                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `basic.json`                     | 24 steps: reads, status changes, subtasks, dependencies, move, tags, and the AI commands against the fake `claude`. Output of `next`, `show` and `list` is compared (JSON).                                                                                  |
| `edge-bulk-update.json`          | `update --from` when the model answers `null` for `details`, `testStrategy` and `subtasks` (#229).                                                                                                                                                           |
| `edge-cancelled-dependency.json` | `next` when a task depends on a cancelled task (#231).                                                                                                                                                                                                       |
| `edge-stale-lock.json`           | `set-status` when a crashed older save left a stale `tasks.json.lock` file (#234).                                                                                                                                                                           |
| `phase1-dependencies.json`       | Add, remove, validate and fix dependencies, a subtask ID as a dependency, and the failures: self-dependency, cycle, unknown ID. A deliberately broken graph for validate and fix.                                                                            |
| `phase1-removal.json`            | `remove-task` (one and several IDs), `remove-subtask` (also `--convert`), `clear-subtasks` (one task, `--all`), and their failures (non-subtask, subtask ID, unknown task).                                                                                  |
| `phase1-removal-lists.json`      | Lists of IDs: `remove-subtask` and `clear-subtasks` with one bad ID (nothing changes), `remove-task` on a subtask, `remove-task` refusing a list with an unknown ID.                                                                                         |
| `phase1-structure.json`          | `add-subtask` (new, and converting a task), `move` (task to subtask, subtask to task, several IDs, onto an existing ID, across tags with `--ignore-dependencies`, and the cross-tag conflict).                                                               |
| `phase1-move-dependencies.json`  | `move` across tags with `--with-dependencies` (the moved task's dependencies must arrive in the target tag) and `--ignore-dependencies` (they stay behind).                                                                                                  |
| `phase1-tag-flag.json`           | Every non-tag command with `--tag` on a tag that is not current, and an unknown tag. The current tag's tasks must stay untouched.                                                                                                                            |
| `phase1-tags.json`               | `add-tag` (`--copy-from-current`, `--copy-from`, `--from-branch`), the `tags` subcommands, renaming and deleting the current tag, the older `use-tag`/`rename-tag`/`copy-tag`/`delete-tag`, and the failures (existing tag, unknown tag, removing `master`). |
| `phase1-tags-edge.json`          | Tags in a project with no tasks yet (`tags`, `tags --json`, the first `tags add`), copying from a missing tag, reserved and invalid names, `tags remove` without `--yes` outside a terminal, and listing, using and copying a tag that has no metadata.      |
| `phase1-flat-format.json`        | Reads and writes on an old file with no tags (`{"tasks": [...]}`): a legacy write moves it under `master`; a tm-core write such as `add-dependency` keeps it flat.                                                                                           |
| `phase1-no-master.json`          | A file whose only tag is `sprint`: reads fall back to it, writes to the missing current tag `master` fail until `tags use sprint`.                                                                                                                           |
| `phase3-analyze-complexity.json` | `analyze-complexity` (all tasks, `--id`, `--from`/`--to`, `--research`, a tag, `--output`, an ID with no active task) and `complexity-report`, with the failures: missing report, `--file`, an output outside the project.                                   |
| `phase3-expand.json`             | `expand` (one task, `--num`, `--force`, `--research`, `--tag`, `--all`), the complexity report's count, prompt and a count of 0, and the failures (unknown ID, no ID).                                                                                       |
| `phase3-parse-prd.json`          | `parse-prd` (`--force`, `--append`, `--tag`, `-n`, `--research`, `--clarify --json`), failures.                                                                                                                                                              |
| `phase3-update.json`             | `update-task` (`--id`, positional ID and prompt, `--append`, `--research`, `--tag`), `update --from` (`--tag`, past the last task), and the failures (done task, unknown ID, subtask ID, no prompt).                                                         |
| `phase3-update-subtask.json`     | `update-subtask` (twice on one subtask, a prompt over 100 characters, `--research`), and the failures (a task ID, unknown subtask, a task with no subtasks, no `--prompt`, a tag without the task).                                                          |
| `phase3-scope.json`              | `scope-up` and `scope-down` (one and several IDs, `--strength`, `--prompt`, `--research`, `--tag`), with and without a complexity report, and the failures (no ID, unknown ID, bad strength, `--file`).                                                      |
| `phase4-next.json`               | `next --format json` (a task, another tag, nothing left) and `sync-readme` (with and without `--with-subtasks` and `--status`, an unknown tag, `--file`).                                                                                                    |
| `phase4-models-lang.json`        | `models --set-*` (two roles, an unknown model, a removed provider flag) and `lang`, then both without a config.json. Each write also moves the harness's `claudeCode.pathToClaudeCodeExecutable` into config.local.json.                                     |
| `phase4-init.json`               | `init` re-runs over user edits, `--dry-run`, `--merge-driver` and a failure; shell steps copy root files into `reports/`.                                                                                                                                    |

A step is a list of CLI arguments, or an object: `{"args": [...], "capture":
"stdout"}` also compares what the command printed (use a JSON format), and
`{"shell": "..."}` runs a shell command in the project to prepare state. Every
step is expected to exit 0; add `"expectExit": N` to a step that is meant to
fail. A step that exits otherwise fails the run even when both builds agree,
so a typo in a scenario cannot pass as "no differences". The tool checks the
scenario's shape first and names the step that is wrong.
Scenarios run in separate projects, one probe each, so a difference in one
cannot cloud another. Add a scenario for a new edge case rather than a step to
an existing one.

## Phase 1 coverage

Each command the move into `@tm/core` touches, with the scenario
that runs it on a success path. `fail` marks the scenario with a step that is
meant to exit 1 (`expectExit`). A test checks that this table names every
command, and that each one runs on a success path in some scenario, so a gap
shows up there.

| Command                     | Success                                                                                                | Failure                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `add-dependency`            | `phase1-dependencies.json`, `phase1-tag-flag.json`, `phase1-flat-format.json`, `phase1-no-master.json` | `phase1-dependencies.json` (self, cycle, unknown ID), `phase1-no-master.json`                  |
| `remove-dependency`         | `phase1-dependencies.json`, `phase1-flat-format.json`                                                  | `phase1-dependencies.json`                                                                     |
| `validate-dependencies`     | `phase1-dependencies.json`                                                                             | `phase1-dependencies.json` (broken graph exits 1)                                              |
| `fix-dependencies`          | `phase1-dependencies.json`, `phase1-tag-flag.json`                                                     | none: it repairs the graph and reports instead of failing                                      |
| `clear-subtasks`            | `phase1-removal.json`, `phase1-removal-lists.json`, `phase1-flat-format.json`                          | `phase1-removal.json` (subtask ID), `phase1-removal-lists.json` (unknown ID in a list)         |
| `remove-task`               | `phase1-removal.json`, `phase1-removal-lists.json`, `phase1-flat-format.json`                          | `phase1-removal.json` (unknown ID), `phase1-removal-lists.json` (unknown ID in a list)         |
| `remove-subtask`            | `phase1-removal.json`, `phase1-removal-lists.json`                                                     | `phase1-removal.json` (not a subtask), `phase1-removal-lists.json` (unknown subtask in a list) |
| `add-subtask`               | `phase1-structure.json`, `phase1-removal.json`                                                         | `phase1-structure.json` (circular)                                                             |
| `move`                      | `phase1-structure.json`, `phase1-move-dependencies.json`, `phase1-tag-flag.json`                       | `phase1-structure.json` (existing ID, cross-tag conflict), `phase1-no-master.json`             |
| `add-tag`, `tags add`       | `phase1-tags.json`, `phase1-tags-edge.json`                                                            | `phase1-tags.json` (existing tag), `phase1-tags-edge.json` (reserved, invalid name)            |
| `tags` / `tags list`        | `phase1-tags.json`, `phase1-flat-format.json`, `phase1-tags-edge.json`                                 | none                                                                                           |
| `tags use`, `use-tag`       | `phase1-tags.json`, `phase1-no-master.json`                                                            | `phase1-tags.json` (unknown tag)                                                               |
| `tags rename`, `rename-tag` | `phase1-tags.json` (also the current tag)                                                              | `phase1-tags.json` (unknown tag), `phase1-tags-edge.json` (reserved name)                      |
| `tags copy`, `copy-tag`     | `phase1-tags.json`                                                                                     | `phase1-tags.json` (unknown tag)                                                               |
| `tags remove`, `delete-tag` | `phase1-tags.json` (also the current tag)                                                              | `phase1-tags.json` (`master`), `phase1-tags-edge.json` (no `--yes` outside a terminal)         |

`--from-branch` names the tag after the current git branch. The tags scenario
creates the branches and a commit with `git -c user.name=x -c user.email=y commit`,
because the isolated `HOME` has no git identity. The harness removes `GIT_*`
variables from the environment, so these git steps never touch a real
repository, even when the run starts inside a hook of a linked worktree.

The `--tag` option (writing to a tag that is not current is a separate code
path) is exercised by `phase1-tag-flag.json` for `add-dependency`,
`remove-dependency`, `validate-dependencies`, `fix-dependencies`,
`clear-subtasks`, `remove-task`, `remove-subtask`, `add-subtask` and `move`.

## Known quirks the scenarios pin on purpose

These are behaviours of the current code that look wrong. The scenarios record
them as they are, so a difference in one of them means the behaviour changed.
Decide deliberately whether the change is intended (and update the expectation
and this list) instead of accepting the difference quickly. In particular, a
tidy-up that "fixes" a type can change what a dependency means.

- **On a subtask, the type of a dependency ID carries its meaning.** In a
  subtask's list a bare number up to 99 names a sibling subtask and a string
  names a task (`resolveSubtaskDependency` in
  `packages/tm-core/src/modules/dependencies/subtask-dependency.ts`, used by
  `dependency-edit.ts` there). `add-dependency`
  writes `"1"` (a string) on a subtask, and
  `remove-subtask --convert` makes the parent a string dependency of the new task
  (`["4"]`). So on subtask
  2.2 a stored `1` means subtask 2.1, while `"1"` means task 1, and
  `phase1-flat-format.json` and `phase1-no-master.json` leave 2.2 with
  `[1, "1"]`: two different dependencies, not a repeat.
  A migration that normalizes `"1"` to `1` would silently turn a dependency
  on task 1 into one on sibling 2.1. On a top-level task, `add-dependency`
  and `add-task` write strings and `add-dependency` rewrites the list it adds
  to into that form (`[2, "1"]` became `["1", "2"]` in #290), through
  `toTaskDependency` in the same file.
- **Removing a dependency that is not there succeeds.** `remove-dependency`
  exits 0 for a task that never depended on the other
  (`phase1-dependencies.json`). An unknown task ID does fail.
- **`validate-dependencies` does not report a duplicate** such as `[2, 3, 3]`,
  while `fix-dependencies` removes it and lists it as `duplicate`.
- **`list --format json` on the no-master file** reports `"tag": "master"` in
  its metadata while it shows the tasks of `sprint`.

## Expected differences from published releases

See [RELEASE-DIFFERENCES.md](RELEASE-DIFFERENCES.md).

## What is not compared

Human-formatted output (tables, colors), the order of unrelated output lines,
timing, and files outside `.taskgraph/{config.json,state.json,tasks,reports}`.
Timestamps and temporary paths are masked, `metadata.schemaVersion` is dropped,
and JSON keys are sorted before comparing. That has a cost: two builds that
both write a timestamp look the same even if one stops updating it, and a
difference in key order is invisible. A missing key still shows. Each build runs with its own
`HOME`, and AI commands run against the fake `claude` in `../fakes`, so results
do not depend on this machine or on a real model.
