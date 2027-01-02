/**
 * @fileoverview Errors about a project file, worded with the fix: a file or
 * folder this user can't use, and a JSON file that doesn't parse, naming git
 * conflict markers when that is why.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { ERROR_CODES, TaskGraphError } from './taskgraph-error.js';

type HintedError = TaskGraphError & { hint?: string };

const PERMISSION_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);

/** Node's own wording: `EACCES: permission denied, rename '/a/b' -> '/a/c'` */
const PERMISSION_TEXT = /\b(EACCES|EPERM|EROFS): [^,'"]+, (\w+) '(.+)'/;

/** What writeAtomically adds to a file's name while it saves */
const TEMP_FILE = /\.taskgraph-\d+-[0-9a-f]+\.tmp$/;

/** What the failed call was doing, as `Can't <verb> <path>` */
const VERBS: Record<string, string> = {
	mkdir: 'create',
	open: 'open',
	read: 'read',
	rename: 'replace',
	rm: 'delete',
	rmdir: 'delete',
	scandir: 'read',
	unlink: 'delete'
};

/** The path as the user would type it: relative inside the current folder */
export function shownPath(filePath: string): string {
	const relative = path.relative(process.cwd(), filePath);
	return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
		? relative
		: filePath;
}

function permissionMessage(verb: string, filePath: string, code?: string) {
	return code === 'EROFS'
		? {
				message: `Can't ${verb} ${shownPath(filePath)}: the disk is read-only`,
				hint: 'Run this from a copy of the project you can write to'
			}
		: {
				message: `Can't ${verb} ${shownPath(filePath)}: permission denied`,
				hint: 'Give your user access to it, then try again'
			};
}

/**
 * A file permission error, as Node threw it or quoted in another error's
 * message, in plain words with the fix; undefined for any other error
 */
export function describePermissionError(
	error: unknown
): { message: string; hint: string } | undefined {
	const text = error instanceof Error ? error.message : String(error);
	const found = PERMISSION_TEXT.exec(text);
	if (!found) return undefined;
	const [, code, call, paths] = found;
	const filePath = paths.split("' -> '")[0];
	// Name the file being saved, not the temp file that couldn't be made
	const saved = filePath.replace(TEMP_FILE, '');
	return permissionMessage(
		saved === filePath ? (VERBS[call] ?? 'use') : 'write to',
		saved,
		code
	);
}

/** Why a step failed: a permission error in plain words, else the error's own message */
export function errorText(error: unknown): string {
	return describePermissionError(error)?.message ?? (error as Error).message;
}

/**
 * Throw at once when `target` can't be written, instead of leaving a file
 * lock to retry for ten seconds as if another process held it. A path that
 * doesn't exist passes: creating it reports its own error.
 */
export async function assertWritable(target: string): Promise<void> {
	try {
		await fs.access(target, fs.constants.W_OK);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (!code || !PERMISSION_CODES.has(code)) return;
		const { message, hint } = permissionMessage('write to', target, code);
		throw Object.assign(
			new TaskGraphError(
				message,
				ERROR_CODES.FILE_WRITE_ERROR,
				{ resource: target },
				error as Error
			),
			{ hint }
		);
	}
}

const CONFLICT_MARKER = /^(<{7}|={7}|>{7})(\s|$)/m;

/** The line of the first git conflict marker, or undefined without one */
export function conflictLine(text: string): number | undefined {
	const marker = CONFLICT_MARKER.exec(text);
	return marker ? text.slice(0, marker.index).split('\n').length : undefined;
}

/**
 * How to finish a merge that left conflict markers in `file`. The merge
 * driver covers the tasks folder: once this clone has it, git can redo that
 * file's merge task by task.
 */
export function conflictFix(file: string): string {
	// Pasted into a shell, so a folder name can't split it or run anything
	const quoted = /^[\w./\\:@~-]+$/.test(file)
		? file
		: `'${file.replaceAll("'", "'\\''")}'`;
	return /(^|[\\/])\.taskgraph[\\/]tasks[\\/](tasks|archive)\.json$/.test(file)
		? `Run \`taskgraph init --merge-driver\`, then \`git checkout --merge ${quoted}\` to redo the merge by task, then \`git add\` it`
		: 'Resolve the conflict in the file, then try again';
}

/**
 * A file that exists but doesn't parse. The user message names the file the
 * way the user would type it and points at the line, which is what they need
 * to fix it by hand.
 */
export function invalidJsonError(
	filePath: string,
	text: string,
	error: SyntaxError
): HintedError {
	const shown = shownPath(filePath);
	const conflict = conflictLine(text);
	const position = /\(line (\d+) column (\d+)\)/.exec(error.message);
	const where = position ? ` (line ${position[1]}, column ${position[2]})` : '';

	return Object.assign(
		new TaskGraphError(
			`Invalid JSON in file ${filePath}: ${error.message}`,
			ERROR_CODES.JSON_PARSE_ERROR,
			{
				resource: filePath,
				userMessage: conflict
					? `${shown} has a git merge conflict (line ${conflict})`
					: `${shown} isn't valid JSON${where}`
			},
			error
		),
		conflict ? { hint: conflictFix(shown) } : {}
	);
}
