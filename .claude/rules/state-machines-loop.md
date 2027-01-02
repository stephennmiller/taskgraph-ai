---
description: The loop's state machines (serial run, loop trust); update it when you change one
paths:
  - "packages/tm-core/src/modules/loop/**"
---

# State machines: the loop

Machines 7 and 8 of [state-machines.md](state-machines.md), which has the
index and the rest. Paths are under `packages/tm-core/src/modules/`.

## 7. Serial loop run

`loop/services/loop.service.ts`, `LoopService.run`.

Iteration result: `success`, `blocked`, `error`, `complete`. Final status:
`all_complete`, `nothing_ready`, `max_iterations`, `budget_reached`,
`blocked`, `error`.

| From      | Event                          | To                      |
| --------- | ------------------------------ | ----------------------- |
| start     | every task done or cancelled   | all_complete, no run    |
| start     | no task ready                  | nothing_ready, no run   |
| iterating | last ready task done           | the two above           |
| iterating | outage (limit, sign-in, API)   | error, no task blocked  |
| iterating | `complete`, nothing ready      | as the start rows end   |
| iterating | `complete`, a task still ready | iterating (as success)  |
| iterating | `blocked`, a task ready        | iterating               |
| iterating | 3 errors or 2 stalls in a row  | task blocked, iterating |
| iterating | nothing ready after that       | error                   |
| iterating | trust withdrawn                | `TRUST_LOST`            |
| iterating | resume fails with 0 turns      | retried fresh           |
| iterating | budget or iteration cap        | budget or iteration end |

Invariants:

- A task preset run over a tag where `next` finds nothing starts no Claude
  Code session, at the start or between iterations (#1160, #1281). A pinned
  task and a prompt that picks its own work still run. The CLI asks
  `loop.nothingToRun` first, so such a run prints why and no sign-in,
  approval question or intro; both use `tasks.whyNothingReady`. A run whose
  last iteration failed ends as `error` (#861).
- An outage (`services/claude-failure.ts`, #1280) is read only from a result
  event with `is_error`, or the output of a failed process that sent none,
  never from the reply of a run that ended well.
- An approved run checks trust before each iteration.
- A retried iteration never applies a status twice: the fresh retry runs
  only when the resumed one did no turns.
- An interrupted task is picked up again by `interruptedTask`.
- The progress file only appends. tasks.json is the source of truth.

`stopProcessGroup` stops every Claude Code the loop starts: SIGTERM to
its process group, SIGKILL after 5 seconds or once it exited.

## 8. Loop trust

`loop/loop-trust.ts`. States: untrusted, trusted (hash of tasks and
instructions). `trustLoop` sets it, `keepLoopTrust` rolls the hash forward
between iterations, `untrustLoop` removes it (github import and
`parse-prd --append` call it). `go` asks before it plans, whatever is
stored (`isGoTrusted`), and stores a yes only when its loop step starts,
for the project root resolved then. The file is written under a lock with an
atomic rename.

The entry also holds a hash per progress file, checked when the prompt
attaches it (`attachesProgress`), and one per custom prompt file in the
repository, with the files it attaches (`isPromptApproved`). A run rolls each
of those forward, after its last write too, only if it was approved before the
run first wrote to it. The instructions include those in folders below the
project (`loop-trust-nested.ts`).
