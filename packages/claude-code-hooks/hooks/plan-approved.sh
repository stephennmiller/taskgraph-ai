#!/bin/sh
# PostToolUse hook for ExitPlanMode, which runs once the user approves a plan:
# reminds Claude to save a plan with several parts as tasks before building.
# hooks.json matches every tool and narrows with `if`, because a matcher that
# names ExitPlanMode turns Claude Code's /plan sidebar off for the user.

d="${TASKGRAPH_PROJECT_ROOT:-${CLAUDE_PROJECT_DIR:-$PWD}}"
[ -f "$d/.taskgraph/config.json" ] || [ -f "$d/.taskgraph/tasks/tasks.json" ] || exit 0
in=
while IFS= read -r l || [ -n "$l" ]; do in="$in$l"; done
# For a Claude Code that ignores `if`. Quotes inside a string are escaped, so
# the plan's text can't match.
case "$in" in *'"tool_name":"ExitPlanMode"'*) ;; *) exit 0 ;; esac
command -v taskgraph >/dev/null 2>&1 || exit 0

cat <<'JSON'
{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"This project tracks work in TaskGraph. If the approved plan has several separate parts, save each part as a task before building: `taskgraph add-task --help` shows how to add them all from one JSON file. Put the decisions behind each part in its details, since the plan file isn't in the repo. If the plan is one change that fits easily in this session, just build it. If it's for a task already in progress, log it there with `taskgraph note` instead."}}
JSON
exit 0
