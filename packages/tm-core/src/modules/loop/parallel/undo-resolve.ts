/**
 * @fileoverview `--merge`: an outage can stop Claude Code partway through
 * resolving a conflict (#1280). A merge left in progress there would keep the
 * next run from merging the task's finished branch.
 */

import { runGit } from '../../../common/utils/git-utils.js';

/**
 * Put the task's worktree and branch back at `tip`, the commit the resolve
 * started from. Untracked files stay. Best effort: TaskWorktrees.work tells
 * whether the worktree is clean.
 */
export async function undoResolve(
	worktree: string,
	branch: string,
	tip: string
): Promise<void> {
	const git = async (...args: string[]) =>
		(await runGit(args, { cwd: worktree, timeoutMs: 0 })).stdout.trim();
	try {
		// In a folder that lost its .git, git would reset the project's own
		// checkout: there the folder is below the top, so it has a prefix
		if (await git('rev-parse', '--show-prefix')) return;
		if ((await git('symbolic-ref', 'HEAD')) !== `refs/heads/${branch}`) return;
		await git('reset', '--hard', '--quiet', tip);
	} catch {
		// Left as it is
	}
}
