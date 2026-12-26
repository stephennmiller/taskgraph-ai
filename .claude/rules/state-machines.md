---
description: Every state machine in TaskGraph, its states, invariants and transitions; update it when you change one
paths:
  - "packages/tm-core/src/modules/tasks/**"
  - "packages/tm-core/src/modules/storage/**"
  - "packages/tm-core/src/modules/loop/**"
  - "packages/tm-core/src/modules/github/**"
  - "packages/tm-core/src/modules/git/**"
  - "packages/tm-core/src/common/constants/**"
---

# State machines

TaskGraph has no state-machine library. Its machines live in a status
field, a few metadata keys, files on disk and git. This file lists each one,
the invariants the code relies on, and how it moves. When you change a
transition or add a writer, update the matching section in the same PR.

Paths are under `packages/tm-core/src/modules/` unless they say otherwise.

## Index

| #   | Machine                     | Where the state lives             |
| --- | --------------------------- | --------------------------------- |
| 1   | Task status                 | `task.status`                     |
| 2   | Parent status from subtasks | derived, written on parent        |
| 3   | Claim                       | `metadata.claimedBy`, `claimedAt` |
| 4   | Task ID                     | live IDs, archive `highestId`     |
| 5   | tasks.json write            | lock file, temp file              |
| 6   | File format                 | shape of tasks.json               |
| 7   | Serial loop run             | locals in `LoopService.run`       |
| 8   | Parallel task               | `ParallelTask.state`, `outcome`   |
| 9   | Merge waves                 | `runMergingWaves`                 |
| 10  | Loop trust                  | trust file, hash per project      |
| 11  | Task worktree               | git, recorded branch tip          |
| 12  | GitHub link                 | `metadata.github`                 |
| 13  | Auto-update                 | cache file, `update.lock`         |

Machines 7 to 11 (the loop) are in
[state-machines-loop.md](state-machines-loop.md).

## 1. Task status

States: `pending`, `in-progress`, `review`, `blocked`, `deferred`, `done`,
`cancelled`. A stored `completed` is read as `done`.

What each status means is one table, `TASK_STATUS_MEANINGS` in
`common/constants/index.ts`. Every status set (complete, pickable,
actionable, finished, active, open, importable) is derived from it. Never
write a status list or set by hand. A complete status satisfies a dependency
and counts toward progress; `next` and claims offer only pickable ones; the
loop counts a finished task as handled.

| Status      | complete | pickable | actionable | finished |
| ----------- | -------- | -------- | ---------- | -------- |
| pending     | no       | yes      | yes        | no       |
| in-progress | no       | yes      | yes        | no       |
| review      | no       | no       | yes        | yes      |
| blocked     | no       | no       | no         | no       |
| deferred    | no       | no       | no         | no       |
| done        | yes      | no       | no         | yes      |
| cancelled   | yes      | no       | no         | no       |

Transitions: any status to any other, through `TaskStatusCommands`
(`tasks/tasks-status-commands.ts`). People need that freedom, so there is
no transition table to enforce.

Guards and side effects:

- Moving to `done` runs the checklist gate (acceptance criteria and
  Definition of Done) and, in a loop, `loop.smokeCommand`. `force` skips
  both. GitHub pull always forces.
- Moving to `pending`, `blocked` or `deferred` clears the claim (machine 3).
- parse-prd stores every new task as `pending`, whatever status the model
  returned (#1102).
- `update-task` and `update-subtask` never change a status, except that
  a rewrite that adds or drops subtasks settles the parent (section 2). Only
  `set-status`, the loop, GitHub pull and the parallel runner do.

Invariants:

- A task's status is always one of the seven above.
- A `done` task passed the gate unless it was forced.

## 2. Parent status from subtasks

`withParentStatus` (`tasks/utils/parent-status.ts`) recomputes a parent
from its subtasks. The write funnel runs it, so no writer has to:
`FileStorage.mutateTasks` and `mutateTagsIn` compare each task's subtask
IDs and statuses before and after the change (`settleChangedParents`) and
settle every task that was there before and whose list changed, with the
parent's done gate. Only a
status change on the same subtasks (same IDs and titles) counts as the
subtask's own; expand --force reuses IDs for new subtasks. A task the
write added (add-task, parse-prd, a move to a new ID or tag, restore)
keeps its status. That covers add-subtask, move, remove-subtask,
remove-task of a subtask, expand, scope and AI rewrites (update-task,
`update --from`).

Subtask `set-status` is the exception: it opts out of the funnel and
settles the parent itself after each ID (`setSubtaskStatusIn`), so a
batch such as `set-status 3.1,3 done` gives the parent the status it set
on purpose.

| Subtasks after the change      | Parent becomes                           |
| ------------------------------ | ---------------------------------------- |
| all complete, one or more done | done, or in-progress if its gate refuses |
| all cancelled                  | unchanged                                |
| any in-progress or done        | in-progress                              |
| all pending                    | pending (claim cleared), set-status only |
| other mixes, parent done       | in-progress, if the change reopens it    |
| other mixes                    | unchanged                                |

Exceptions:

- A parent in `review` stays in review when its last subtask finishes.
- Only a subtask's own status change moves a parent in `review`,
  `blocked`, `deferred` or `cancelled`; the other writers leave it.
- A `done` parent moves back only when the change added a subtask,
  reopened a complete one, or set one to `pending` or `in-progress`
  (`reopensDoneParent`, used by both callers). Cancelling, finishing or
  removing the subtasks it was marked done over leaves it done, and so
  does setting one of them to `blocked`, `deferred` or `review`: the parent
  would stay in progress once the rest were cancelled (#1107). The funnel
  tells subtasks apart by ID and title.
- clear-subtasks and moving a whole task (in a tag or between tags) leave
  the parent's status as it is.

Invariants the rest of the code relies on:

- I1: a `done` parent has only complete subtasks, unless the user marked
  it done over open ones (below). Dependents treat a done
  parent as satisfied, and `next` offers subtasks only of in-progress
  parents, so an open subtask under a done parent is never offered.
- I2: an `in-progress` parent has at least one open subtask. Claims and the
  loop never pick an in-progress task, so a parent whose subtasks are all
  complete stays stuck there.
- I3: a subtask has no subtasks. Move and `add-subtask --task-id` refuse a
  task that has subtasks.

Converting between task and subtask (move, `add-subtask --task-id`,
`remove-subtask --convert`) keeps every field of the source, including
`acceptanceCriteria` and metadata, except `subtasks` and `parentId`.

`set-status <parent> done` with open subtasks is allowed on purpose: it is
an explicit user action. The `done` exception above says what reopens
it.

The git merge driver writes tasks.json outside the funnel, so it settles
too (`git/merge-driver/merge-settle.ts`, #1093): a task whose merged
status and subtasks together are neither branch's as written goes through
`settleChangedParents` against each branch's subtasks, with the done gate
(the Definition of Done from the project's config files). A task whose
status and subtasks one branch wrote is left as that branch wrote it, also
when the other edited another field. It also drops, and reports, a
dependency on a task one branch removed while the other added the
dependency. A dependency on a done or cancelled task the incoming branch
took out stays: that branch may have archived it, and its archive.json
isn't readable during the merge.

## 3. Claim

A claim marks who is working on an in-progress task:
`metadata.claimedBy` and `metadata.claimedAt` (`tasks/utils/claim.ts`).
A parallel run also records its own `claimPid` and `claimHost`, and the
worker it spawned as `claimWorkerPid` (with `--container`, the docker
client). The claim is stale once the run and the worker are both gone.
A Claude Code session's claim (`next --claim`, or `set-status in-progress`,
which adds `claimVia: "set-status"`) records that Claude Code as
`claimSession`, `<CLAUDE_PID>@<host hash>`, and is stale once it is gone
(#1286). `tasks/utils/claim-session.ts` decides who holds what.

| From      | Event                                | To                   |
| --------- | ------------------------------------ | -------------------- |
| unclaimed | `next --claim`, parallel runner      | claimed, in-progress |
| unclaimed | session's `set-status in-progress`   | claimed, in-progress |
| claimed   | another session's `in-progress`      | kept, `heldBy` told  |
| claimed   | `set-status in-progress --force`     | taken over           |
| stale     | session's `set-status in-progress`   | taken over           |
| stale     | the resumed session's `prime`        | claimed, new process |
| claimed   | parallel runner spawns the worker    | worker recorded      |
| stale     | `next --claim`, parallel runner      | taken over           |
| claimed   | status to pending, blocked, deferred | unclaimed            |
| claimed   | status to done, review, cancelled    | who and when kept    |
| claimed   | settle: abort, failure, no work      | unclaimed            |

Invariants:

- `claimNextInTasks` takes an unstarted task, or an in-progress one only
  when its claim is stale (resumed first). It never takes a live one.
- `next` (`getNext`) and the serial loop skip a task, and its subtasks,
  that a live claim holds for another claimant or another live process.
- Any status change drops `claimPid`/`claimHost`/`claimWorkerPid`/
  `claimSession`, so a reopened task never looks like a dead run's.
- The worker is recorded in one locked write, only while the task is still
  in-progress under the same `claimedBy` and `claimPid`.
- A `next --claim` that names no process, or one on another host, is never
  stale.
- A `set-status` claim is made only when `CLAUDE_PID` is known (not at a
  terminal, over MCP or in an older Claude Code), and holds only while that
  process is seen alive on this host. Anything uncertain counts as free: a
  wrong claim would hide work someone left.
- `prime` and the hooks leave out only what another session or parallel run
  is seen to hold, and only when a session asks. A person, and a session a
  loop started, sees every task.
- Same `CLAUDE_PID`, new session ID (`/clear`): still the same holder.
- Same session ID, new `CLAUDE_PID` (`claude --resume`): `prime`, which the
  hooks run, puts the new process on the session's stale claims
  (`renewClaimsIn`). Until then another session can take them over.
- The merge driver merges a claim as one value: the later one, or none when
  either branch gave the task up.
- A claim never blocks a status change, and a session a loop started never
  replaces its run's claim.
- Only `updateStatuses` (the CLI and MCP tool) claims; the loop's and GitHub
  pull's own status changes don't.

Known limits: a container can outlive its docker client; a rerun that
takes the claim over then stops at the leftover container (`docker rm -f`
it). A run killed between spawning a worker and recording it leaves an
unrecorded worker.

## 4. Task ID

| From     | Event                     | To                 |
| -------- | ------------------------- | ------------------ |
| free     | add-task, parse-prd, move | live               |
| live     | archive                   | archived (ID kept) |
| archived | restore                   | live               |
| live     | remove-task, move off     | retired            |

Each tag records `metadata.highestId`, the highest task ID it has ever
held, on every write (`applyTagUpdate` in `tag-update.ts`). `nextTaskId`
and `withFreeIds` hand out IDs above the highest of that mark, the live IDs
and the archive's `highestId`. That covers add-task, parse-prd (including
`--force`), `remove-task --convert`, GitHub import and moves between tags.
`tags remove` and `tags rename` leave a tombstone
`{ tasks: [], metadata: { highestId } }` under the old name in
archive.json, so a tag recreated with that name numbers above it (#1064).
A copy, rename or `move --to-tag` bringing an ID at or below it is
refused, except a rename back (`renamedTo`): `assertNoRetiredIds`, which
`mutateTags` runs for any tag a write creates (#1095). `tags add` on that
name copies its `highestId` into the new tag, so `move --to-tag` numbers
above it.
A tag copy strips `metadata.github` and the claim keys from every task
and subtask, so two tags never link the same issue (#1063).
The merge driver merges the mark as a max and renumbers an incoming new
task whose ID this branch used and removed (#1040). An incoming task under
an archived ID keeps it only when it is the archived task restored: the
same `createdAt` and title, or every field when `createdAt` isn't
recorded (#1094).

Invariant everything relies on: an ID names one task for its whole life.
The merge driver, GitHub link recovery and every in-flight AI write find a
task by ID only.

Known limits: `move --to=<id>` within a tag may name a removed ID on
purpose, and subtask IDs within a parent can still be reused. The
destination must pass `isAssignableTaskId` (`validation/task-id.ts`): each
part 1 or more and at most 15 digits, so `0`, `4.0` and a number past 2^53
are refused (#1096).

## 5. tasks.json write

`storage/adapters/file-storage/file-operations.ts`:

| From    | Event                              | To                        |
| ------- | ---------------------------------- | ------------------------- |
| idle    | write requested                    | queued (in-process queue) |
| queued  | `proper-lockfile` acquired         | locked                    |
| locked  | re-read, modify, temp file, rename | written                   |
| locked  | modifier throws                    | idle, file unchanged      |
| written | `afterWrite`, unlock               | idle                      |

Invariants:

- Every writer goes through `mutateTasks`, `mutateTags` or
  `modifyTagged`, which re-read under the lock. AI results merge into what
  is on disk at write time.
- A write is all or nothing: temp file, then rename.
- The first two refuse a write adding an unknown status or priority
  or a bad ID (`assertNoNewTaskProblems`, #1119).
- Lock order is always tasks.json, then archive.json, and tasks.json,
  then progress.json.

With `github.progress: "github"` (experimental, #1228) `mutateTasks` runs
the change on tasks.json with `.taskgraph/progress.json` laid over it
(`progress-cache.ts`): changed status, updatedAt, assignee, claim keys and
`metadata.github` go to progress.json as `pending: true` entries, and
tasks.json gets only the plan, keeping its frozen status (`pending` for a
new task). A change to progress only leaves tasks.json unwritten. Reads
(`loadTasks`) lay the cache over the file the same way. Only a changed
status or assignee (or a new item) marks an entry pending; a new link
base or claim alone keeps the entry's flag as it was.

A 4-process stress run (20 mixed writes each) lost no update.

## 6. File format

| From            | Event                | To                  |
| --------------- | -------------------- | ------------------- |
| missing or `{}` | first write          | tagged              |
| standard        | write to master      | standard            |
| standard        | write to another tag | tagged, master kept |
| any             | write                | schemaVersion >= 2  |

IDs are saved as strings. Each written task and subtask has its keys in a
fixed order ending with `id`, and a tag's metadata holds no
`lastModified`/`taskCount`/`completedCount` (dropped on write), so plain
`git merge` (GitHub) merges edits and appends cleanly (#1209).
`taskgraph format` (`formatTasksFile`) saves every tag unchanged through
`mutateTags`, so a project can commit a layout change on its own; `--check`
writes nothing and exits 1 when that save would change the file (#1225). The git merge driver
(`git/merge-driver/merge-tasks-json.ts`) is a pure three-way merge that
matches tasks by ID; an ID both sides added is renumbered on the incoming
side with its references.

## 12. GitHub link

`github/`. A task's `metadata.github` holds the issue number,
`lastPushedStatus`, `bodyHash`, assignee, an `includeDetails` flag (the
next push without the option keeps the body's format, #1181) and an
`imported` flag.

Pull (`pull-planner.ts`) is a three-way merge against `lastPushedStatus`:

| Local vs base | Remote vs base      | Plan                         |
| ------------- | ------------------- | ---------------------------- |
| same          | same                | skip                         |
| changed       | same                | skip (local wins until push) |
| changed       | changed to the same | sync                         |
| same          | changed             | apply (forced)               |
| changed       | changed, differs    | conflict, local kept         |

Push runs in two passes: create every missing issue, then update bodies
and state. A third pass then matches each issue's GitHub "blocked by"
relationships to its task's dependencies (#1186); it removes only
blockers linked to a task, and a failure there is a warning, not an error.
With `github.project` set, a fourth pass adds each issue to that Projects
board and sets its Status and Priority where they differ (#1191); a
problem there is also a warning.
Links are recovered by a `(tag, id)` marker in the issue body.

With `github.progress: "github"` (`github/github-progress.ts`), set-status
and `next --claim` write each pending task's issue label and state,
assignee and board card at once (`progress-writer.ts`), move the link's
bases and clear `pending` (`ProgressStore.settle`, only while the entry
still holds what was sent). A failure, or a loop session, leaves the entry
pending; the loop's end and `github push` (before it plans) send it.
Subtasks stay in the cache. Pull turns an `apply` on a pending entry into a
conflict and never writes it. A claim reads the issue before and after
writing: someone else assigned first, or a login sorting before this one
assigned at the same moment, makes this clone take GitHub's status and
assignee and claim the next task (three tries).

Invariant: `lastPushedStatus` is the status GitHub holds for the issue.
Pass 1 records the status of the issue it created or recovered, and pass 2
records the task's status once it has written it, so a push cut off between
the passes never makes a pull revert the task (#1041).

A removed task's ID is never handed to a new task (machine 4), so link
recovery by `(tag, id)` can't adopt another task's issue (#1040).

## 13. Auto-update

`apps/cli/src/utils/auto-update/`: check (cached for an hour, ten minutes
after a failure), take `update.lock` (`O_EXCL`, a stale lock is taken
over), `npm i -g`, restart with the skip flag set. MCP server start is
idempotent; SIGINT and SIGTERM stop it.
