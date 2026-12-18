# @tm/claude-code-plugin

## Unreleased

- The `loop` slash command is gone from the plugin. Work tasks with `/taskgraph:next` and `/taskgraph:to-done` in your own session.
- `/taskgraph:init` no longer installs the CLI; install `taskgraph-ai` yourself first.
- The slash commands no longer take a `research` modifier; the CLI keeps `--research`.
- The research skill uses the built-in web tools only, and the task-checker agent uses the `taskgraph` CLI only.
- `/taskgraph:update-task` is now `/taskgraph:update`, the name of the CLI command it runs. There is no alias.
- Argument hints use one style: `<required>` and `[optional]`, lowercase with hyphens (`<task-id>`, `[status]`, `<prd-file>`).
- Needs `taskgraph` 0.63.18 or later.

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
