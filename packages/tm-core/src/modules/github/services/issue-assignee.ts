/**
 * @fileoverview Moving an issue's assignee, for push and for the writes
 * `github.progress: "github"` makes on each status change (#1228)
 */

import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';
import { stripTerminalControls } from '../../../common/utils/terminal-text.js';
import type { IssueClient } from '../adapters/issue-tracker.interface.js';
import type { IssueRef, RemoteIssue } from '../types.js';
import { issueRef } from './issue-renderer.js';

/**
 * Move the issue from the last synced assignee (`base`) to the task's,
 * leaving anyone else assigned on GitHub alone. The add goes first: GitHub
 * ignores a login it can't assign without an error, and the old assignee
 * stays until the new one has taken
 * @param pace Runs before each write
 * @returns The new base: the task's assignee if GitHub kept it
 */
export async function reassignIssue(
	client: IssueClient,
	pace: () => Promise<void>,
	{
		repo,
		number,
		base,
		assignee,
		taskId
	}: {
		repo: string;
		number: IssueRef;
		base: string | undefined;
		assignee: string | undefined;
		taskId: string;
	}
): Promise<string | undefined> {
	if (client.reassign) {
		await pace();
		return client.reassign(number, base, assignee);
	}
	let issue: RemoteIssue | undefined;
	if (assignee) {
		await pace();
		issue = await withAssigneeHint(
			() => client.changeAssignees(number, 'add', [assignee]),
			{ assignee, repo, taskId }
		);
		// With no base there is no one to keep; GitHub drops every assignee
		// without push access, and the task keeps its own as on create
		if (base && !heldBy(issue, assignee)) {
			throw errorWithHint(
				ERROR_CODES.API_ERROR,
				`${stripTerminalControls(assignee)} could not be assigned to issue ${issueRef(number)}`,
				assigneeHint(assignee, repo, taskId)
			);
		}
	}
	if (base && base !== assignee) {
		await pace();
		issue = await client.changeAssignees(number, 'remove', [base]);
	}
	return issue ? heldBy(issue, assignee) : undefined;
}

/**
 * The base after a write that sent `assignee`: it, if GitHub kept it.
 * Without push access GitHub drops assignees silently, and a base naming
 * someone else would have the next push remove them
 */
export function heldBy(
	issue: RemoteIssue,
	assignee: string | undefined
): string | undefined {
	return assignee && issue.assignees.includes(assignee) ? assignee : undefined;
}

/**
 * Run a GitHub write that sets `assignee`; GitHub refuses (422) a login that
 * can't be assigned in the repo, so say how to fix that
 */
export async function withAssigneeHint<T>(
	write: () => Promise<T>,
	{
		assignee,
		repo,
		taskId
	}: { assignee: string | undefined; repo: string; taskId: string }
): Promise<T> {
	try {
		return await write();
	} catch (error) {
		if (
			!assignee ||
			!(error instanceof Error) ||
			!/\(422\)/.test(error.message)
		) {
			throw error;
		}
		throw Object.assign(error, {
			hint: assigneeHint(assignee, repo, taskId)
		});
	}
}

function assigneeHint(assignee: string, repo: string, taskId: string) {
	return `Only collaborators on ${repo} can be assigned. Add ${stripTerminalControls(assignee)} as a collaborator, or change it with \`taskgraph update ${taskId} --assignee <login>\``;
}
