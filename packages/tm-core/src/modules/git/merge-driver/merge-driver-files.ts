/**
 * @fileoverview The Git side of the merge driver for tasks.json and
 * archive.json: run a merge on git's three temporary files, and set the
 * driver up in a repository.
 *
 * Git calls the driver as `<command> %O %A %B %P` (ancestor, current, other,
 * path) and takes the content of `%A` afterwards as the result. Exit 0 means
 * merged; non-zero means conflicted, and git leaves the file in the index
 * as unmerged. The driver always leaves `%A` as valid JSON: when a side
 * can't be parsed it doesn't touch `%A` at all (the current branch's file).
 *
 * Setup is two parts: `.gitattributes` lines, committed, that route
 * tasks.json to the driver named `taskgraph` and archive.json to
 * `taskgraph-archive`, and the `merge.<name>.*` entries in `.git/config`,
 * which git never shares, so each clone runs the setup once. A clone
 * without the config falls back to git's normal text merge, so the
 * attributes are safe to commit.
 */

import fs from 'node:fs';
import path from 'node:path';
import { TASKGRAPH_TASKS_FILE } from '../../../common/constants/paths.js';
import { runGitSync } from '../../../common/utils/git-utils.js';
import { parseJson } from '../../../common/utils/parse-json.js';
import { writeAtomically } from '../../../common/utils/write-atomically.js';
import { readDefinitionOfDone } from '../../config/services/config-file.js';
import { writeProjectFile } from '../../storage/adapters/file-storage/file-operations.js';
import {
	ARCHIVE_FILE_NAME,
	archivePathFor,
	readArchiveSync
} from '../../tasks/utils/archive.js';
import { mergeArchiveJson } from './merge-archive-json.js';
import { mergeTasksJson, type TasksMergeResult } from './merge-tasks-json.js';

/** The driver's name in `.gitattributes` and `merge.<name>.*` */
export const MERGE_DRIVER_NAME = 'taskgraph';

/**
 * The files the driver merges (relative to the project root) and the driver
 * name each is routed to. archive.json has a name of its own because a CLI
 * from before it had a driver would merge it as tasks.json and renumber
 * archived tasks; such a clone has no `merge.taskgraph-archive` config, so
 * git text-merges archive.json there instead.
 */
const MERGED_FILES = [
	{ file: TASKGRAPH_TASKS_FILE, driver: MERGE_DRIVER_NAME },
	{
		// Beside tasks.json; not path.posix, which some CLI specs mock away
		file: TASKGRAPH_TASKS_FILE.replace(/[^/]+$/, ARCHIVE_FILE_NAME),
		driver: `${MERGE_DRIVER_NAME}-archive`
	}
];

/** The `.gitattributes` lines, relative to the project root */
export const MERGE_DRIVER_ATTRIBUTES = MERGED_FILES.map(
	({ file, driver }) => `${file} merge=${driver}`
);

/** Git's placeholders: ancestor, current (also the output), other, path */
const DRIVER_ARGS = 'merge-driver %O %A %B %P';

export interface MergeDriverFiles {
	/** `%O`, the common ancestor; empty when the file is new on both sides */
	basePath: string;
	/** `%A`, the current branch; the merged result is written here */
	oursPath: string;
	/** `%B`, the branch being merged in */
	theirsPath: string;
	/**
	 * `%P`, the file being merged, resolved. archive.json merges as the
	 * archive; anything else as tasks.json. The other file of the pair is
	 * read from beside it in the working tree, which during a merge still
	 * holds this branch's version (git writes results after all drivers run).
	 * There, new incoming tasks never take an ID archive.json holds, and the
	 * archive reports an incoming archived ID tasks.json reuses. A file
	 * that is missing or can't be read is skipped.
	 */
	path?: string;
}

export type MergeDriverOutcome =
	| ({ status: 'merged' | 'conflicted' } & Omit<TasksMergeResult, 'merged'>)
	| {
			status: 'unreadable';
			side: 'base' | 'ours' | 'theirs';
			reason: string;
	  };

/**
 * Merge git's three versions of tasks.json and write the result to `%A`.
 * `conflicted` means the file was written with the current branch's value
 * for each conflicting field; `unreadable` means nothing was written.
 */
export function runTasksMergeDriver(
	files: MergeDriverFiles
): MergeDriverOutcome {
	const sides = [
		['base', files.basePath],
		['ours', files.oursPath],
		['theirs', files.theirsPath]
	] as const;
	const parsed: Record<string, unknown> = {};
	let oursText = '';
	for (const [side, file] of sides) {
		let text: string;
		try {
			text = fs.readFileSync(file, 'utf8');
		} catch (error) {
			return { status: 'unreadable', side, reason: (error as Error).message };
		}
		if (side === 'ours') oursText = text;
		if (text.trim() === '') {
			parsed[side] = undefined;
			continue;
		}
		try {
			parsed[side] = parseJson(text);
		} catch (error) {
			return { status: 'unreadable', side, reason: (error as Error).message };
		}
		// An array, string or null at the top isn't a tasks file; merging it
		// as one would drop that side's content without a conflict
		const value = parsed[side];
		if (value === null || typeof value !== 'object' || Array.isArray(value)) {
			return {
				status: 'unreadable',
				side,
				reason: 'not a JSON object'
			};
		}
	}

	const file = files.path;
	const { merged, ...report } =
		file && path.basename(file) === ARCHIVE_FILE_NAME
			? mergeArchiveJson(parsed.base, parsed.ours, parsed.theirs, {
					tasks: readJsonOrNone(
						path.join(path.dirname(file), path.basename(TASKGRAPH_TASKS_FILE))
					)
				})
			: mergeTasksJson(parsed.base, parsed.ours, parsed.theirs, {
					archive: file ? readJsonOrNone(archivePathFor(file)) : {},
					// tasks.json is two folders below the project root
					definitionOfDone: file
						? readDefinitionOfDone(path.resolve(path.dirname(file), '../..'))
						: []
				});
	const content =
		JSON.stringify(merged, null, 2) + (oursText.endsWith('\n') ? '\n' : '');
	writeAtomically(files.oursPath, content);

	return {
		status: report.conflicts.length > 0 ? 'conflicted' : 'merged',
		...report
	};
}

/** The parsed file, or none when it is missing or unreadable */
function readJsonOrNone(file: string): unknown {
	try {
		return readArchiveSync(file);
	} catch {
		return {};
	}
}

export interface MergeDriverCommandOptions {
	/** Whether `taskgraph` is on PATH, so git can run it by name */
	onPath: boolean;
	/** Node's executable, for running this CLI by its path */
	execPath: string;
	/** The CLI's entry script */
	scriptPath: string;
}

/**
 * What git runs when the TaskGraph CLI is gone (uninstalled, a clone on a
 * machine without it, a moved npx cache): git's own line-based merge of the
 * same three files. It writes conflict markers into `%A` and exits non-zero
 * on a clash, exactly like a repository with no merge driver at all.
 */
export const MERGE_DRIVER_FALLBACK =
	'git merge-file -L ours -L base -L theirs %A %O %B';

/**
 * The command git runs (through `sh`, also on Windows). `taskgraph` when
 * it's on PATH, so upgrades keep working; otherwise this CLI by its absolute
 * path (npx, local installs). Either way it first checks that the CLI is
 * still there and, if not, falls back to {@link MERGE_DRIVER_FALLBACK}, so a
 * missing install gives a normal conflict instead of a failed merge that
 * silently keeps this branch's file.
 */
export function mergeDriverCommand(options: MergeDriverCommandOptions): string {
	const fallback = `else ${MERGE_DRIVER_FALLBACK}; fi`;
	if (options.onPath) {
		return `if command -v taskgraph >/dev/null 2>&1; then taskgraph ${DRIVER_ARGS}; ${fallback}`;
	}
	// Double quotes for sh, then `%` doubled: git expands `%A` and friends
	// anywhere in the command, and reads `%%` as one `%`
	const quote = (value: string) =>
		`"${value.replace(/(["\\$`])/g, '\\$1')}"`.replace(/%/g, '%%');
	const node = quote(options.execPath);
	const script = quote(options.scriptPath);
	return `if [ -x ${node} ] && [ -f ${script} ]; then ${node} ${script} ${DRIVER_ARGS}; ${fallback}`;
}

/** The path of the first executable with this name in a PATH directory, or null */
export function findOnPath(
	name: string,
	envPath = process.env.PATH ?? '',
	extensions = process.platform === 'win32'
		? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')
		: ['']
): string | null {
	for (const dir of envPath.split(path.delimiter)) {
		if (!dir) continue;
		for (const ext of extensions) {
			try {
				const file = path.join(dir, name + ext.toLowerCase());
				const stat = fs.statSync(file);
				if (!stat.isFile()) continue;
				if (process.platform !== 'win32')
					fs.accessSync(file, fs.constants.X_OK);
				return file;
			} catch {
				// not here
			}
		}
	}
	return null;
}

export interface MergeDriverInstallResult {
	/**
	 * What happened to `.gitattributes` in the project root. `kept`: a line
	 * already gives tasks.json or archive.json another merge attribute, left
	 * as it is (a missing line for the other file is still added)
	 */
	attributes: 'created' | 'updated' | 'unchanged' | 'kept';
	/**
	 * Whether `.git/config` already had this exact driver command (for both
	 * driver names). `kept`: a `merge.<name>.driver` is a command TaskGraph
	 * didn't write, left as it is
	 */
	config: 'set' | 'unchanged' | 'kept';
}

/** Whether a configured driver command is one {@link mergeDriverCommand} wrote */
const isOurCommand = (command: string) =>
	command.includes(` ${DRIVER_ARGS}`) &&
	command.includes(MERGE_DRIVER_FALLBACK);

/**
 * The merge attribute an existing `.gitattributes` line gives `file`
 * (`merge=x`, `merge`, `-merge`, `!merge`), or undefined. Only lines naming
 * the file itself count; a wider pattern is the user's business, and ours,
 * added after it, takes precedence for this one file.
 */
function existingMergeAttribute(
	lines: string[],
	file: string
): string | undefined {
	let found: string | undefined;
	for (const line of lines) {
		const [pattern, ...attributes] = line.split(/\s+/);
		if (pattern.replace(/^\//, '') !== file) continue;
		for (const attribute of attributes) {
			if (/^[-!]?merge(=|$)/.test(attribute)) found = attribute;
		}
	}
	return found;
}

export class NotAGitRepositoryError extends Error {
	constructor(projectRoot: string) {
		super(`${projectRoot} isn't in a Git repository`);
		this.name = 'NotAGitRepositoryError';
	}
}

const git = (projectRoot: string, args: string[]) =>
	runGitSync(args, { cwd: projectRoot }).trim();

/** A `git config` value, or '' when it isn't set */
function gitConfig(projectRoot: string, args: string[]): string {
	try {
		return git(projectRoot, ['config', ...args]);
	} catch {
		return ''; // not set
	}
}

/**
 * The TaskGraph merge drivers that `.gitattributes` routes tasks.json or
 * archive.json to but that no git config defines, so git text-merges the
 * file without a word: a fresh clone has the committed attributes but not
 * `.git/config` (#1192). Null when no attribute names one of them, or
 * outside a Git work tree; empty when every one is defined.
 */
export function missingMergeDrivers(projectRoot: string): string[] | null {
	let output: string;
	try {
		output = git(projectRoot, [
			'check-attr',
			'merge',
			'--',
			...MERGED_FILES.map(({ file }) => file)
		]);
	} catch {
		return null; // not a Git work tree, or no git
	}
	// `<path>: merge: <value>`, one line per file
	const ours = MERGED_FILES.map(({ driver }) => driver);
	const routed = [
		...new Set(output.split('\n').map((line) => line.split(': ').pop()))
	].filter((value): value is string => ours.includes(value ?? ''));
	if (routed.length === 0) return null;
	return routed.filter(
		(name) => gitConfig(projectRoot, ['--get', `merge.${name}.driver`]) === ''
	);
}

/** Whether `projectRoot` is inside a Git work tree */
export function isInsideGitWorkTree(projectRoot: string): boolean {
	try {
		return git(projectRoot, ['rev-parse', '--is-inside-work-tree']) === 'true';
	} catch {
		return false;
	}
}

/**
 * Set up the merge driver: add the `.gitattributes` lines (keeping what's
 * there) and point `merge.taskgraph.driver` and
 * `merge.taskgraph-archive.driver` at `command`. Safe to repeat, and a
 * project set up before archive.json had a driver gets its line and config.
 * A merge attribute for either file or a `merge.<name>.driver` that
 * TaskGraph didn't write is the user's own setup and is left alone (`kept`).
 *
 * @throws NotAGitRepositoryError when `projectRoot` isn't in a Git work tree
 */
export function installMergeDriver(
	projectRoot: string,
	command: string
): MergeDriverInstallResult {
	if (!isInsideGitWorkTree(projectRoot)) {
		throw new NotAGitRepositoryError(projectRoot);
	}

	const attributesFile = path.join(projectRoot, '.gitattributes');
	let attributes: MergeDriverInstallResult['attributes'] = 'unchanged';
	const existing = fs.existsSync(attributesFile)
		? fs.readFileSync(attributesFile, 'utf8')
		: null;
	const lines = (existing ?? '').split(/\r?\n/).map((line) => line.trim());
	const missing: string[] = [];
	for (const [i, { file, driver }] of MERGED_FILES.entries()) {
		const current = existingMergeAttribute(lines, file);
		if (current === undefined) missing.push(MERGE_DRIVER_ATTRIBUTES[i]);
		else if (current !== `merge=${driver}`) attributes = 'kept';
	}
	if (missing.length > 0) {
		const separator = existing && !existing.endsWith('\n') ? '\n' : '';
		// A root file, so a link to another project file is allowed, as init allows
		writeProjectFile(
			projectRoot,
			attributesFile,
			`${existing ?? ''}${separator}${missing.join('\n')}\n`,
			{ linkInProject: true }
		);
		if (attributes !== 'kept') {
			attributes = existing === null ? 'created' : 'updated';
		}
	}

	let config: MergeDriverInstallResult['config'] = 'unchanged';
	for (const { driver: name } of MERGED_FILES) {
		const result = configureDriver(projectRoot, name, command);
		if (result === 'kept' || config === 'unchanged') config = result;
	}

	return { attributes, config };
}

/** Point `merge.<name>.driver` at `command`, unless the user set their own */
function configureDriver(
	projectRoot: string,
	name: string,
	command: string
): MergeDriverInstallResult['config'] {
	const key = `merge.${name}`;
	const read = (entry: string) =>
		gitConfig(projectRoot, ['--local', '--get', `${key}.${entry}`]);
	const driver = read('driver');
	if (driver === command) return 'unchanged';
	// Someone set up their own driver under this name; don't replace it
	if (driver !== '' && !isOurCommand(driver)) return 'kept';
	// The command first: a `merge.<name>` section with a name but no driver
	// makes git stop with "lacks command line" instead of falling back to a
	// text merge
	git(projectRoot, ['config', '--local', `${key}.driver`, command]);
	if (read('name') === '') {
		git(projectRoot, ['config', '--local', `${key}.name`, 'TaskGraph merge']);
	}
	return 'set';
}
