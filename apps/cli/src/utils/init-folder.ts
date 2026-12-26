/**
 * @fileoverview What `init` and `go` print when a folder is no place to set
 * up a project (#1287), e.g.
 *
 *   ✗ This folder is inside the TaskGraph project at ~/app
 *     Work from ~/app to use it, or run `taskgraph init --separate` for a second one here
 */

import type { InitFolderIssue } from '@tm/core';
import { displayPath } from '../completion/install.js';
import { terminalSafe } from '../ui/formatters/markdown-formatters.js';

export function describeInitFolderIssue(issue: InitFolderIssue): {
	message: string;
	hint: string;
} {
	if (issue.reason === 'inside-project') {
		const project = terminalSafe(displayPath(issue.project));
		return {
			message: `This folder is inside the TaskGraph project at ${project}`,
			hint: `Work from ${project} to use it, or run \`taskgraph init --separate\` for a second one here`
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
