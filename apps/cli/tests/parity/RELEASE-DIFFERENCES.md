# Expected differences from published releases

Against `taskgraph-ai@0.54.14` (the latest release when the Phase 1 scenarios
were added), `basic.json` and the `edge-*` scenarios show none: it already has
the audit fixes below.

Against `taskgraph-ai@0.54.7`, the last release before them, these differences
are the audit fixes, not regressions:

- `edge-bulk-update.json`: 0.54.7 writes `null` over `details`, `subtasks` and
  `testStrategy`; the current build keeps them (#229).
- `edge-cancelled-dependency.json`: the current build offers the task that
  depends on a cancelled task; 0.54.7 finds no next task (#231).
- `edge-stale-lock.json`: the current build takes over the stale lock; 0.54.7
  fails with `ENOTDIR` (#234). The report also lists that step as one that "did
  not exit as expected" for 0.54.7, so this scenario exits 1 against it.

`basic.json` has no differences from either release.
