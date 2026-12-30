/**
 * @fileoverview `loop --parallel --container --merge`: which files on a
 * branch keep it from being merged without a person reading it. The work was
 * done in a container, and these are what git, Claude Code or loop act on
 * in this checkout without being asked:
 *
 * - what the loop approval covers (`approvedPaths`), and any instruction,
 *   settings or `.taskgraph` file at any depth, with what it imports
 * - git's hooks folder, hook managers' folders and config, attributes,
 *   submodules, and the config files and scripts git's config names
 * - scripts that Claude Code's hooks, its MCP servers or
 *   `loop.smokeCommand` name, and any `node_modules`, where `npx` looks
 * - a file that is here but not in git, which merging could replace
 * - every symlink, since a later write could follow it into one of these
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	TASKGRAPH_CONFIG_FILE,
	TASKGRAPH_LOCAL_CONFIG_FILE
} from '../../../common/constants/paths.js';
import { runGit } from '../../../common/utils/git-utils.js';
import { isWithin } from '../../../common/utils/project-root-finder.js';
import { approvedPaths } from '../loop-trust.js';
import { type ApprovedPaths, fileTree } from '../loop-trust-files.js';

/** Files and folders that count wherever they are, as `fold` writes them */
const NAMES = new Set([
	'claude.md',
	'claude.local.md',
	'.claude',
	'.mcp.json',
	'.taskgraph',
	'.gitattributes',
	'.gitmodules',
	'.lfsconfig',
	'.githooks',
	'.husky',
	'.lefthook',
	'.lefthook-local',
	'.pre-commit-config.yaml',
	'node_modules'
]);

/** Lefthook's config, and the `HEAD` that makes a folder a bare repository git would use */
const FILE_NAMES = /^(\.?lefthook(-local)?\.(ya?ml|toml|json)|head)$/;

/** Git config sections whose values can name a program or a file git reads */
const CONFIG_SECTIONS =
	/^(alias|core|credential|diff|difftool|filter|gpg|hook|include|includeif|interactive|merge|mergetool|pager|remote|sequence|submodule|trailer|uploadpack)\./;

/** Markdown that Claude Code loads by itself and follows `@path` imports in, folded */
const INSTRUCTIONS = /(^|\/)(claude(\.local)?\.md|\.claude\/.*\.md)$/;

const SYMLINK = '120000';
const SUBMODULE = '160000';

/**
 * A path as a disk that ignores case and look-alike or invisible characters
 * (macOS) would match it
 */
const fold = (file: string) =>
	file
		.normalize('NFKD')
		.replace(/\p{Cf}/gu, '')
		.toLowerCase();

/** Where a path leads through symlinks, also when what it leads to is missing */
function followed(file: string, links = 0): string {
	try {
		return fs.realpathSync(file);
	} catch {
		const parent = path.dirname(file);
		if (parent === file || links > 40) return file;
		try {
			return followed(path.resolve(parent, fs.readlinkSync(file)), links + 1);
		} catch {
			return path.join(followed(parent, links), path.basename(file));
		}
	}
}

/**
 * The words of a command line, any of which may be a script's path, with
 * quotes taken both as the end of a word and as part of one (`"$DIR"/x.sh`)
 */
const words = (command: string) =>
	[command, command.replace(/["']/g, '')].flatMap((text) =>
		text.split(/[\s"'`;|&()<>=!,]+/).filter(Boolean)
	);

/** Every string in a JSON value, less Claude Code's permission rules */
function strings(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	if (typeof value !== 'object' || value === null) return [];
	return Object.entries(value).flatMap(([key, v]) =>
		key === 'permissions' ? [] : strings(v)
	);
}

function readJson(file: string): any {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		return undefined;
	}
}

/** The files and folders in the repository that count for this project */
class Covered {
	private readonly files = new Set<string>();
	private readonly trees = new Set<string>();

	constructor(private readonly top: string) {}

	private add(set: Set<string>, file: string): void {
		for (const full of [file, followed(file)]) {
			if (isWithin(this.top, full)) {
				set.add(fold(path.relative(this.top, full).split(path.sep).join('/')));
			}
		}
	}

	addFile(file: string): void {
		this.add(this.files, file);
	}

	/** A folder and all under it, or a file */
	addTree(file: string): void {
		this.add(this.trees, file);
	}

	/**
	 * Each word of a command run from `dir`, also without a leading `/` or
	 * `$VAR/`: in `$(git rev-parse --show-toplevel)/x.sh` that's this folder
	 */
	addCommand(command: string, dir: string): void {
		for (const word of words(command)) {
			this.addFile(path.resolve(dir, word.replace(/^(\$\{?\w+\}?)?\/+/, '')));
			this.addFile(
				path.resolve(
					dir,
					word.replace(/^~(?=\/)/, () => os.homedir())
				)
			);
		}
	}

	/** How many paths it holds, to see whether a pass added any */
	get size(): number {
		return this.files.size + this.trees.size;
	}

	/** @param file - Relative to the repository, as git prints it */
	has(file: string): boolean {
		const folded = fold(file);
		const parts = folded.split('/');
		return (
			parts.some((part) => NAMES.has(part)) ||
			FILE_NAMES.test(parts[parts.length - 1]) ||
			this.files.has(folded) ||
			this.trees.has('') ||
			parts.some((_, i) => this.trees.has(parts.slice(0, i + 1).join('/')))
		);
	}
}

/** The hooks folders, and the files and commands git's config names */
async function addGitPaths(covered: Covered, top: string): Promise<void> {
	const common = (
		await runGit(['rev-parse', '--git-common-dir'], { cwd: top })
	).stdout.trim();
	const hookDirs = [path.resolve(top, common, 'hooks')];
	const fields = (
		await runGit(['config', '--list', '--show-origin', '--includes', '-z'], {
			cwd: top
		})
	).stdout.split('\0');
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const origin = fields[i].startsWith('file:')
			? path.resolve(top, fields[i].slice('file:'.length))
			: undefined;
		const [key] = fields[i + 1].split('\n', 1);
		const value = fields[i + 1].slice(key.length + 1);
		if (origin) covered.addFile(origin);
		if (!CONFIG_SECTIONS.test(key)) continue;
		if (key === 'core.hookspath') {
			hookDirs.push(
				path.resolve(
					top,
					value.replace(/^~(?=\/)/, () => os.homedir())
				)
			);
		} else if (key.startsWith('include')) {
			// Also one that isn't there yet
			const dir = origin ? path.dirname(origin) : top;
			covered.addFile(
				path.resolve(
					dir,
					value.replace(/^~(?=\/)/, () => os.homedir())
				)
			);
		} else {
			covered.addCommand(value, top);
		}
	}
	for (const dir of hookDirs) {
		covered.addTree(dir);
		// Husky's git hooks run the scripts in the folder above
		if (path.basename(dir) === '_') covered.addTree(path.dirname(dir));
		let names: string[] = [];
		try {
			names = fs.readdirSync(dir);
		} catch {
			// No hooks folder
		}
		// A hook that links to a script kept elsewhere in the repository
		for (const name of names) covered.addTree(path.join(dir, name));
	}
}

/** Scripts named by the commands Claude Code and loop start on their own */
function addNamedScripts(covered: Covered, root: string): void {
	const commands = [
		'.mcp.json',
		'.claude/settings.json',
		'.claude/settings.local.json'
	].flatMap((file) => {
		const settings = readJson(path.join(root, file));
		// A plugin marketplace kept in the repository: its plugins hold hooks
		for (const market of Object.values<any>(
			settings?.extraKnownMarketplaces ?? {}
		)) {
			const dir = market?.source?.path;
			if (typeof dir === 'string') covered.addTree(path.resolve(root, dir));
		}
		return strings(settings);
	});
	for (const file of [TASKGRAPH_CONFIG_FILE, TASKGRAPH_LOCAL_CONFIG_FILE]) {
		commands.push(
			...strings(readJson(path.join(root, file))?.loop?.smokeCommand)
		);
	}
	for (const command of commands) {
		covered.addCommand(
			command.replace(
				/\$(CLAUDE_PROJECT_DIR\b|\{CLAUDE_PROJECT_DIR(:-[^}]*)?\})/g,
				'.'
			),
			root
		);
	}
}

/** What this checkout tracks: each path, and whether it's a symlink */
async function trackedFiles(top: string): Promise<Map<string, boolean>> {
	const { stdout } = await runGit(['ls-files', '--stage', '-z'], { cwd: top });
	return new Map(
		stdout
			.split('\0')
			.filter(Boolean)
			.map((entry) => [
				entry.slice(entry.indexOf('\t') + 1),
				entry.startsWith(SYMLINK)
			])
	);
}

/**
 * What the instruction files in any folder import. The approval has only the
 * ones Claude Code loads at start; it loads the rest when it works there
 */
function addImports(covered: Covered, top: string, tracked: string[]): void {
	const paths: ApprovedPaths = { files: new Set(), trees: new Set() };
	const instructions = tracked.filter((file) => INSTRUCTIONS.test(fold(file)));
	fileTree(top, top, () => true, [], instructions, paths);
	for (const file of paths.files) covered.addFile(file);
}

/** Symlinks tracked at a path that counts: what they lead to counts too */
function addLinkTargets(covered: Covered, top: string, links: string[]): void {
	let before: number;
	do {
		before = covered.size;
		for (const link of links) {
			if (covered.has(link)) covered.addTree(path.join(top, link));
		}
	} while (covered.size > before);
}

/**
 * Every path a commit on `branch` that HEAD lacks changes, against each of
 * its parents: what merging can change here, however the history was made
 */
async function changedPaths(
	top: string,
	branch: string
): Promise<Array<{ file: string; modes: string[] }>> {
	const { stdout } = await runGit(
		[
			'-c',
			'log.showRoot=true',
			'-c',
			'log.diffMerges=separate',
			'-c',
			'diff.relative=false',
			'log',
			'-m',
			'--raw',
			'-z',
			'--format=',
			'--no-renames',
			'--no-ext-diff',
			'--ignore-submodules=none',
			`HEAD..refs/heads/${branch}`,
			'--'
		],
		{ cwd: top }
	);
	const fields = stdout.split('\0');
	const changed: Array<{ file: string; modes: string[] }> = [];
	for (let i = 0; i + 1 < fields.length; i++) {
		const modes = /^\n?:(\d{6}) (\d{6}) /.exec(fields[i]);
		if (modes) changed.push({ file: fields[++i], modes: modes.slice(1) });
	}
	return changed;
}

/**
 * The files on a container's branch that need a person's review before it
 * merges, relative to the repository, or undefined when there are none.
 * Rejects when git can't tell; the branch mustn't be merged then either
 */
export async function filesToReview(
	projectRoot: string,
	branch: string
): Promise<string[] | undefined> {
	const root = fs.realpathSync(projectRoot);
	const top = fs.realpathSync(
		(
			await runGit(['rev-parse', '--show-toplevel'], { cwd: root })
		).stdout.replace(/\r?\n$/, '')
	);
	const covered = new Covered(top);
	const approved = approvedPaths(root);
	for (const file of approved.files) covered.addFile(file);
	for (const file of approved.trees) covered.addTree(file);
	addNamedScripts(covered, root);
	await addGitPaths(covered, top);
	const tracked = await trackedFiles(top);
	addImports(covered, top, [...tracked.keys()]);
	addLinkTargets(
		covered,
		top,
		[...tracked].flatMap(([file, isLink]) => (isLink ? [file] : []))
	);
	// Git replaces an ignored file without a word
	const onlyHere = (file: string) =>
		!tracked.has(file) &&
		fs.lstatSync(path.join(top, file), { throwIfNoEntry: false })?.isFile();

	const files = new Set<string>();
	for (const { file, modes } of await changedPaths(top, branch)) {
		if (
			modes.includes(SYMLINK) ||
			modes.includes(SUBMODULE) ||
			covered.has(file) ||
			onlyHere(file)
		) {
			files.add(file);
		}
	}
	return files.size ? [...files].sort() : undefined;
}
