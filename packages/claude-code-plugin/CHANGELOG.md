# @tm/claude-code-plugin

## Unreleased

- `/taskgraph:loop` and `/taskgraph:go` no longer run Claude Code with permission prompts off from inside Claude Code. Add `sandbox` to run in Docker, or run the command they give you in your own terminal.
- `/taskgraph:go <prd-file>` runs `taskgraph go`: it plans a PRD into tasks and has Claude Code build them. `sandbox` runs it in Docker; without it, the command gives you the line to run in your own terminal, where `go` asks before Claude Code works without permission prompts.
- `/taskgraph:update-task` is now `/taskgraph:update`, the name of the CLI command it runs. There is no alias.
- Argument hints use one style: `<required>` and `[optional]`, lowercase with hyphens (`<task-id>`, `[status]`, `<prd-file>`).
- Needs `taskgraph` 0.63.18 or later, the first release with `go`.

## 0.0.10

## 0.0.9

## 0.0.8

## 0.0.7

## 0.0.6

## 0.0.5

## 0.0.4

## 0.0.3

## 0.0.3

## 0.0.2
