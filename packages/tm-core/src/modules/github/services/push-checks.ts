/**
 * @fileoverview What push asks before it plans, beyond the issues: which
 * open pull requests will close an issue (#1227), and whether it runs from
 * the repository's default branch (#1228). Each is an extra: a failure is a
 * warning, and the push goes on as before
 */

import {
	ERROR_CODES,
	TaskGraphError
} from '../../../common/errors/taskgraph-error.js';
import { getCurrentBranch } from '../../../common/utils/git-utils.js';
import type { IssueClient } from '../adapters/issue-tracker.interface.js';
import type { IssueRef } from '../types.js';

/** A tracker's way to say it lacks something: see IssueClient */
export const isNotImplemented = (error: unknown): error is TaskGraphError =>
	error instanceof TaskGraphError && error.code === ERROR_CODES.NOT_IMPLEMENTED;

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/**
 * The open pull request that closes each issue, by issue number (the
 * lowest, when several do); a warning when GitHub can't say
 */
export async function closingPullRequests(
	client: IssueClient,
	numbers: IssueRef[]
): Promise<{ closing: Map<IssueRef, number>; warnings: string[] }> {
	const closing = new Map<IssueRef, number>();
	if (numbers.length === 0) return { closing, warnings: [] };
	try {
		for (const [n, prs] of await client.getClosingPullRequests(numbers)) {
			closing.set(n, Math.min(...prs));
		}
		return { closing, warnings: [] };
	} catch (error) {
		// A tracker without them has nothing to wait for
		if (isNotImplemented(error)) return { closing, warnings: [] };
		return {
			closing,
			warnings: [
				`Could not read which pull requests close issues (${messageOf(error)}); done tasks' issues are closed now`
			]
		};
	}
}

/**
 * A warning when push runs from a branch other than the repository's
 * default one: the tracker would then show statuses that aren't merged. None
 * outside git, on a detached HEAD, or when the tracker can't say
 */
export async function branchWarning(
	projectRoot: string,
	client: IssueClient,
	tracker: string
): Promise<string | undefined> {
	const branch = await getCurrentBranch(projectRoot);
	if (!branch || branch === 'HEAD') return undefined;
	const main = await client.getRepo().then(
		(repo) => repo.defaultBranch,
		() => undefined
	);
	if (!main || main === branch) return undefined;
	return `Pushing from branch ${branch}, not ${main}: ${tracker} gets task statuses that aren't merged yet. Push from ${main} once this branch merges`;
}

/**
 * The client's own login. A token that cannot read its own user (Actions'
 * GITHUB_TOKEN) only turns off link recovery, so it gives undefined; any
 * other failure (rate limits too) stops the push, which without recovery
 * could duplicate issues
 */
export async function viewerOf(
	client: IssueClient
): Promise<string | undefined> {
	try {
		return await client.getViewer();
	} catch (error) {
		if (
			error instanceof Error &&
			/\((403|404)\)/.test(error.message) &&
			!/rate limit/i.test(error.message)
		) {
			return undefined;
		}
		throw error;
	}
}
