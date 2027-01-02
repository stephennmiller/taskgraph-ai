/**
 * @fileoverview `taskgraph github progress on|off` (#1228): move task
 * progress (status, assignee, claims and the GitHub links) between the
 * committed tasks.json and the gitignored .taskgraph/progress.json, and set
 * `github.progress` to match. Both directions are safe to run again.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
	GITIGNORE_FILE,
	TASKGRAPH_CONFIG_FILE,
	TASKGRAPH_PROGRESS_FILE,
	TASKGRAPH_TASKS_FILE
} from '../../common/constants/paths.js';
import { errorWithHint } from '../../common/errors/taskgraph-error.js';
import { setProgressMode } from '../config/services/project-settings.js';
import { addGitignoreLine } from '../init/gitignore.js';
import type { ProgressMode } from '../storage/adapters/file-storage/progress-cache.js';
import type { GitHubDomain } from './github-domain.js';

export interface ProgressSwitchResult {
	mode: ProgressMode;
	/** The files this run changed, to commit (project-relative) */
	changed: string[];
	/** on: statuses and assignees the pull took from GitHub */
	pulled?: number;
	/** on: why the pull didn't run; the next `github pull` does it */
	pullError?: string;
	/** off: changes that never reached GitHub; the next push sends them */
	queued?: number;
}

type Host = Pick<
	GitHubDomain,
	'resolveRepo' | 'requireLogin' | 'pull' | 'requireTasks'
>;

/** The files a switch may change, the ones to commit */
const COMMITTED = [GITIGNORE_FILE, TASKGRAPH_CONFIG_FILE, TASKGRAPH_TASKS_FILE];

const read = (file: string) => {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch {
		return undefined;
	}
};

/**
 * on: refuse without a GitHub repo and sign-in, pull once, ignore
 * progress.json, set the mode, then seed the cache from tasks.json and
 * take links, assignees and claims out of it. off: pull (which relinks
 * every task by its issue marker; a failed pull changes nothing), write the
 * cache back into tasks.json, then set the mode; progress.json stays.
 * @param from The mode this process started in
 */
export async function switchProgress(
	host: Host,
	projectRoot: string,
	from: ProgressMode,
	to: ProgressMode,
	options: { repo?: string; queued: () => Promise<number> }
): Promise<ProgressSwitchResult> {
	const files = COMMITTED.map((f) => path.join(projectRoot, f));
	const before = files.map(read);
	const result: ProgressSwitchResult = { mode: to, changed: [] };
	const setMode = () => {
		const saved = setProgressMode(projectRoot, to);
		if (!saved.success) {
			const { code, message, hint } = saved.error;
			throw errorWithHint(code, message, hint);
		}
	};
	if (to === 'github') {
		const repo = await host.resolveRepo(options.repo);
		await host.requireLogin();
		try {
			// In mode 'file' this updates tasks.json, which seeds the cache below
			const pull = await host.pull({ repo, allTags: true });
			result.pulled = pull.applied + pull.assigned;
		} catch (error) {
			result.pullError = error instanceof Error ? error.message : String(error);
		}
		addGitignoreLine(projectRoot, TASKGRAPH_PROGRESS_FILE);
		// The mode first: if the strip then fails, a re-run finishes it
		setMode();
		await host.requireTasks().switchProgress('github');
	} else if (from === 'github') {
		// A clone links a task only once a push or pull relinks it (mode
		// 'github' keeps links out of tasks.json): write back unlinked, and
		// the next push in mode 'file' opens a second issue for each
		const pull = await host.pull({
			repo: await host.resolveRepo(options.repo),
			allTags: true
		});
		result.pulled = pull.applied + pull.assigned;
		result.queued = await options.queued();
		// tasks.json first: until the mode changes, the cache is still read
		await host.requireTasks().switchProgress('file');
		setMode();
	}
	result.changed = COMMITTED.filter((_, i) => read(files[i]) !== before[i]);
	return result;
}
