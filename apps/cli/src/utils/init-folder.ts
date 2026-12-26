/**
 * @fileoverview What `init` and `go` print when a folder is no place to set
 * up a project (#1287), e.g.
 *
 *   ✗ This folder is inside the TaskGraph project at ~/app
 *     To use its tasks, run taskgraph from that folder
 *     To make a second project here, add --separate to this command
 */

import type { InitFolderIssue } from '@tm/core';
import { displayPath } from '../completion/install.js';
import { terminalSafe } from '../ui/formatters/markdown-formatters.js';

/** `command` is the one that stopped; `go` has no --separate of its own */
export function describeInitFolderIssue(
	issue: InitFolderIssue,
	command: 'init' | 'go'
): {
	message: string;
	hint: string;
} {
	if (issue.reason === 'inside-project') {
		const project = terminalSafe(displayPath(issue.project));
		return {
			message: `This folder is inside the TaskGraph project at ${project}`,
			hint: [
				'To use its tasks, run `taskgraph` from that folder',
				command === 'init'
					? 'To make a second project here, add `--separate` to this command'
					: 'To make a second project here, run `taskgraph init --separate` first'
			].join('\n  ')
		};
	}
	return {
		message:
			issue.reason === 'home'
				? 'This is your home folder; every folder below it would share its tasks'
				: 'This is the top of the filesystem; every folder below it would share its tasks',
		hint: "cd into your project's folder, then run `taskgraph init`"
	};
}
