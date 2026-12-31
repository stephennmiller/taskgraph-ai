/**
 * @fileoverview Instruction files below the project folder. Claude Code
 * loads those of a folder once it works on a file there
 * (code.claude.com/docs/en/memory), so a loop approval covers them too
 */

import fs from 'node:fs';
import path from 'node:path';
import { runGitSync } from '../../common/utils/git-utils.js';
import { isWithin } from '../../common/utils/project-root-finder.js';
import { fold } from './loop-trust-files.js';

/** Bound on the walk used where git can't list the files */
const WALK_MAX_ENTRIES = 200_000;

const SYMLINK = '120000';
const SUBMODULE = '160000';

const INSTRUCTIONS = new Set(['claude.md', 'agents.md']);
const LOCAL_INSTRUCTIONS = 'claude.local.md';

/** Hashed for every project already; listing them again would end old approvals */
const COVERED = new Set([
	'claude.md',
	LOCAL_INSTRUCTIONS,
	'.taskgraph/claude.md'
]);

/**
 * The path to hash because of this file: itself, or the `.claude/rules` or
 * `.claude/skills` it is in; undefined when Claude Code doesn't load it.
 * @param local - Whether a `CLAUDE.local.md` counts
 */
function hashedFor(file: string, local: boolean): string | undefined {
	const folded = fold(file).split('/');
	if (COVERED.has(folded.join('/')) || folded[0] === '.claude') return;
	const at = folded.indexOf('.claude');
	const rest = at < 0 ? folded.slice(-1) : folded.slice(at + 1);
	// `.claude` itself is listed as a file when it is a link
	if (rest.length === 0) return file;
	if (at >= 0 && (rest[0] === 'rules' || rest[0] === 'skills')) {
		return file
			.split('/')
			.slice(0, at + 2)
			.join('/');
	}
	if (rest.length > 1) return;
	return INSTRUCTIONS.has(rest[0]) ||
		(at < 0 && local && rest[0] === LOCAL_INSTRUCTIONS)
		? file
		: undefined;
}

/** A file, or a link to one or to a folder, as a path from the folder listed */
interface Listed {
	file: string;
	tracked: boolean;
	/** A link or a submodule: git, or the walk, lists nothing under it */
	leads?: 'link' | 'submodule';
}

/**
 * What git tracks or would add in a folder, in the repository that folder is
 * in; undefined when git isn't installed or won't use the repository
 */
function gitList(dir: string): Listed[] | undefined {
	try {
		return runGitSync(
			[
				'ls-files',
				'-z',
				'--stage',
				'--cached',
				'--others',
				'--exclude-standard'
			],
			{ cwd: dir, timeoutMs: 10000 }
		)
			.split('\0')
			.filter(Boolean)
			.map((entry) => {
				const staged = /^(\d{6}) [0-9a-f]+ \d\t/.exec(entry);
				return {
					file: entry.slice(staged?.[0].length ?? 0),
					tracked: !!staged,
					...(staged?.[1] === SYMLINK && { leads: 'link' }),
					...(staged?.[1] === SUBMODULE && { leads: 'submodule' })
				};
			});
	} catch {
		return undefined;
	}
}

/** Every file under a folder but `node_modules`; undefined past the bound */
function walk(start: string): Listed[] | undefined {
	const listed: Listed[] = [];
	const folders = [''];
	let seen = 0;
	for (let dir = folders.pop(); dir !== undefined; dir = folders.pop()) {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(path.join(start, dir), { withFileTypes: true });
		} catch {
			continue; // Claude Code can't read it either
		}
		for (const entry of entries) {
			if (++seen > WALK_MAX_ENTRIES) return undefined;
			const file = dir ? `${dir}/${entry.name}` : entry.name;
			if (!entry.isDirectory()) {
				listed.push({
					file,
					tracked: true,
					...(entry.isSymbolicLink() && { leads: 'link' })
				});
			} else if (entry.name !== '.git' && entry.name !== 'node_modules') {
				folders.push(file);
			}
		}
	}
	return listed;
}

/** Where a path leads when that is a folder */
function folderAt(file: string): string | undefined {
	try {
		const real = fs.realpathSync(file);
		return fs.statSync(real).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The instruction files, rules and skills below the project folder, and an
 * `AGENTS.md` in it, as sorted paths from the project. Files git ignores,
 * such as those of installed packages, are left out, and an untracked
 * `CLAUDE.local.md`, which is the user's own. Submodules, and folders that
 * links lead to elsewhere in the repository, are listed the same way.
 * @param top - The repository's top level, or undefined outside one
 * @returns undefined when git can't list them and there are too many to walk
 */
export function nestedInstructions(
	root: string,
	top: string | undefined
): string[] | undefined {
	const found = new Set<string>();
	// By where they are, so links that lead to each other end
	const visited = new Set([root]);
	const folders = [{ at: '', dir: root }];
	for (let next = folders.pop(); next; next = folders.pop()) {
		const { at, dir } = next;
		const listed = (top !== undefined && gitList(dir)) || walk(dir);
		if (!listed) return undefined;
		for (const { file, tracked, leads } of listed) {
			// Behind a link that leads to a folder around the project: listed already
			if (at && !isWithin(root, dir) && isWithin(root, path.join(dir, file)))
				continue;
			const name = at + file;
			const hashed = hashedFor(name, tracked && top !== undefined);
			if (hashed) found.add(hashed);
			if (!leads || top === undefined) continue;
			// Most names below a `.claude` don't count, so a folder found there
			// first would be missed elsewhere; `fileTree` follows those that do
			if (fold(name).split('/').includes('.claude')) continue;
			const target = folderAt(path.join(dir, file));
			if (!target || visited.has(target) || !isWithin(top, target)) continue;
			// What a link leads to in the project is listed where it is
			if (leads === 'link' && isWithin(root, target)) continue;
			visited.add(target);
			folders.push({ at: `${name}/`, dir: target });
		}
	}
	return [...found].sort();
}
