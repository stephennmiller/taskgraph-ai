/**
 * @fileoverview Which changed files are TaskGraph's own state, not work
 */

/**
 * TaskGraph's own files that change while tasks are claimed and worked on,
 * relative to the project: they don't count as uncommitted work. Anything
 * else under `.taskgraph/` (config, docs, templates) does, because the
 * worktrees start from the last commit and wouldn't have it.
 */
const OWN_STATE_PATHS = ['.taskgraph/tasks/', '.taskgraph/state.json'];

/** How `git status` names a `.taskgraph/` folder that was never committed (#1003) */
const UNTRACKED_STATE_FOLDER = '.taskgraph/';

/** Whether `file` (relative to the repository root) is TaskGraph's own state */
export function isTaskGraphState(file: string, projectPrefix: string): boolean {
	const prefix = projectPrefix ? `${projectPrefix}/` : '';
	if (file === prefix + UNTRACKED_STATE_FOLDER) return true;
	return OWN_STATE_PATHS.some((own) =>
		own.endsWith('/') ? file.startsWith(prefix + own) : file === prefix + own
	);
}
