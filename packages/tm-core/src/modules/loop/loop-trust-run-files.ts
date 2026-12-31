/**
 * @fileoverview The files a serial run sends Claude that have an approval
 * hash of their own: its progress file and a custom prompt file
 */

import fs from 'node:fs';
import path from 'node:path';
import { TASKGRAPH_TASKS_FILE } from '../../common/constants/paths.js';
import {
	foldersToTop,
	isWithin
} from '../../common/utils/project-root-finder.js';
import { fileTree, sha256 } from './loop-trust-files.js';
import { isPreset } from './presets/index.js';

/** The files of one serial run that have a hash of their own */
export interface RunFiles {
	progressFile?: string;
	/** A preset's name has no file, so nothing is checked or recorded */
	prompt?: string;
}

/** Symlinks and `..` must not make one path look like another */
export function canonical(projectRoot: string): string {
	try {
		return fs.realpathSync(projectRoot);
	} catch {
		return path.resolve(projectRoot);
	}
}

export const DEFAULT_PROGRESS_FILE = '.taskgraph/progress.txt';

/** The progress file with its folder's symlinks resolved */
export function progressPath(root: string, file: string): string {
	const full = path.resolve(root, file);
	return path.join(canonical(path.dirname(full)), path.basename(full));
}

/** Hash of a progress file: '' when missing or empty, undefined when it can't be read as a file */
export function progressHash(file: string): string | undefined {
	try {
		if (!fs.statSync(file).isFile()) return undefined; // A FIFO would block
		const data = fs.readFileSync(file);
		return data.length ? sha256(data) : '';
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : undefined;
	}
}

/** A prompt file's path, which is from the current folder, as the run reads it */
export const promptPath = (root: string, prompt: string) =>
	progressPath(root, path.resolve(prompt));

/**
 * Hash of a custom prompt file and the files it attaches with `@path`: where
 * it leads, its text and theirs, less the tasks and progress files, which
 * have checks of their own. '' for a preset, a missing file and one that
 * isn't in the repository, which is the user's own; undefined when it can't
 * be read as a file
 */
export function promptHash(
	root: string,
	{ prompt, progressFile = DEFAULT_PROGRESS_FILE }: RunFiles
): string | undefined {
	if (prompt === undefined || isPreset(prompt)) return '';
	const file = promptPath(root, prompt);
	const folders = foldersToTop(root);
	const top = path.resolve(root, folders?.at(-1) ?? '');
	try {
		const real = fs.realpathSync(file);
		// Also as it was typed: a link on the way is the repository's too
		const typed = path.resolve(prompt);
		if (![typed, file, real].some((f) => isWithin(top, f))) return '';
		if (!fs.statSync(real).isFile()) return undefined; // A FIFO would block
		const text = fs.readFileSync(real, 'utf8');
		const paths = { files: new Set<string>(), trees: new Set<string>() };
		const attached = fileTree(root, top, () => true, [], [], paths, text);
		const own = [TASKGRAPH_TASKS_FILE, progressFile].map(
			(f) => `@${path.relative(root, path.resolve(root, f))}`
		);
		return sha256(
			JSON.stringify([
				real,
				text,
				Array.isArray(attached)
					? attached.filter(([name]) => !own.includes(name))
					: attached
			])
		);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : undefined;
	}
}
