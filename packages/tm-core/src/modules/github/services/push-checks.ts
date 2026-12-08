/**
 * @fileoverview What push asks before it plans, beyond the issues: which
 * open pull requests will close an issue (#1227), and whether it runs from
 * the repository's default branch (#1228). Each is an extra: a failure is a
 * warning, and the push goes on as before
 */

import { getCurrentBranch } from '../../../common/utils/git-utils.js';
import type { GitHubClient } from '../adapters/github-client.interface.js';

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/**
 * The open pull request that closes each issue, by issue number (the
 * lowest, when several do); a warning when GitHub can't say
 */
export async function closingPullRequests(
	client: GitHubClient,
	numbers: number[]
): Promise<{ closing: Map<number, number>; warnings: string[] }> {
	const closing = new Map<number, number>();
	if (numbers.length === 0) return { closing, warnings: [] };
	try {
		for (const [n, prs] of await client.getClosingPullRequests(numbers)) {
			closing.set(n, Math.min(...prs));
		}
		return { closing, warnings: [] };
	} catch (error) {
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
 * default one: GitHub would then show statuses that aren't merged. None
 * outside git, on a detached HEAD, or when GitHub can't say
 */
export async function branchWarning(
	projectRoot: string,
	client: GitHubClient
): Promise<string | undefined> {
	const branch = await getCurrentBranch(projectRoot);
	if (!branch || branch === 'HEAD') return undefined;
	const main = await client.getRepo().then(
		(repo) => repo.defaultBranch,
		() => undefined
	);
	if (!main || main === branch) return undefined;
	return `Pushing from branch ${branch}, not ${main}: GitHub gets task statuses that aren't merged yet. Push from ${main} once this branch merges`;
}
