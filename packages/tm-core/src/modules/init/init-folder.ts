/**
 * @fileoverview Whether a folder is a place to set up a project, checked by
 * `taskgraph init`, `taskgraph go` and the MCP `initialize_project` tool
 * before anything is written (#1287).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	isTaskGraphProject,
	realpathOr
} from '../../common/utils/project-root-finder.js';

/** Why init should not just go ahead in a folder */
export type InitFolderIssue =
	/** The user's home folder: the folders below it would use its tasks */
	| { reason: 'home' }
	/** The top of the filesystem, or of a Windows drive */
	| { reason: 'filesystem-root' }
	/** `project`, a folder above, already holds a project */
	| { reason: 'inside-project'; project: string };

/**
 * What is wrong with setting up a project in `dir`, if anything. Nothing is
 * for a folder that already is one, so init can run there again.
 *
 * The search upward goes past a package.json, where findProjectRoot stops:
 * a monorepo package can have its own project, but only when the user says
 * so. It ends at a Git repository's top level, since a repository nested in
 * a project is a project of its own, and leaves out a project in the home
 * folder or the filesystem root, which init no longer makes. Real paths are
 * compared, so a symlink to any of these folders counts as the folder.
 */
export function findInitFolderIssue(dir: string): InitFolderIssue | undefined {
	if (isTaskGraphProject(dir)) return undefined;

	const start = realpathOr(path.resolve(dir));
	const isTop = (folder: string) => path.dirname(folder) === folder;
	// '' when HOME is set but empty, which would resolve to the current folder
	const homedir = os.homedir();
	const home = homedir ? realpathOr(homedir) : undefined;
	if (start === home) return { reason: 'home' };
	if (isTop(start)) return { reason: 'filesystem-root' };

	for (
		let folder = start;
		!isTop(folder) && folder !== home;
		folder = path.dirname(folder)
	) {
		if (isTaskGraphProject(folder)) {
			return { reason: 'inside-project', project: folder };
		}
		if (fs.existsSync(path.join(folder, '.git'))) return undefined;
	}
	return undefined;
}
