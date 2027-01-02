/**
 * @fileoverview The files an interrupted loop task left uncommitted (#998)
 */

import fs from 'node:fs';
import path from 'node:path';
import { runGit } from '../../common/utils/git-utils.js';

/**
 * TaskGraph's own files that change while tasks are claimed and worked on,
 * relative to the project: they don't count as uncommitted work. Anything
 * else under `.taskgraph/` (config, docs, templates) does.
 */
const OWN_STATE_PATHS = ['.taskgraph/tasks/', '.taskgraph/state.json'];

/** How `git status` names a `.taskgraph/` folder that was never committed (#1003) */
const UNTRACKED_STATE_FOLDER = '.taskgraph/';

/** Whether `file` (relative to the repository root) is TaskGraph's own state */
function isTaskGraphState(file: string, projectPrefix: string): boolean {
	const prefix = projectPrefix ? `${projectPrefix}/` : '';
	if (file === prefix + UNTRACKED_STATE_FOLDER) return true;
	return OWN_STATE_PATHS.some((own) =>
		own.endsWith('/') ? file.startsWith(prefix + own) : file === prefix + own
	);
}

/** Same path whatever the symlinks (macOS /var vs /private/var) */
function canonical(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		// Missing: resolve the part that exists
		const parent = path.dirname(p);
		return parent === p
			? path.resolve(p)
			: path.join(canonical(parent), path.basename(p));
	}
}

/**
 * Paths from `git status --porcelain=v1 -z`. A rename or copy entry carries
 * its source path in the next field, which is skipped.
 */
export function parsePorcelainPaths(output: string): string[] {
	const fields = output.split('\0');
	const paths: string[] = [];
	for (let i = 0; i < fields.length; i++) {
		const entry = fields[i];
		if (entry.length < 4) continue;
		paths.push(entry.slice(3));
		if (entry[0] === 'R' || entry[0] === 'C') i++;
	}
	return paths;
}

/**
 * Uncommitted changes, untracked files included, relative to the project
 * folder. Leaves out TaskGraph's state and `except` (the loop's progress
 * file), which the loop writes itself.
 */
export async function uncommittedFiles(
	projectRoot: string,
	except: string
): Promise<string[]> {
	const root = canonical(projectRoot);
	// No time limit: a large repository's `git status` can take a while
	const git = async (args: string[]) =>
		(await runGit(args, { cwd: root, timeoutMs: 0 })).stdout;
	const top = canonical((await git(['rev-parse', '--show-toplevel'])).trim());
	const project = path.relative(top, root).split(path.sep).join('/');
	const output = await git([
		'status',
		'--porcelain=v1',
		'-z',
		'--untracked-files=normal'
	]);
	const skip = canonical(except);
	return parsePorcelainPaths(output)
		.filter((file) => !isTaskGraphState(file, project))
		.map((file) => path.join(top, file))
		.filter((file) => file !== skip)
		.map((file) => path.relative(root, file).split(path.sep).join('/'));
}
