/**
 * @fileoverview Per-user record of projects where `loop` may run Claude with
 * permission prompts off. It lives in the home directory, never in the
 * project, so a cloned repo cannot approve itself. Each approval holds a hash
 * of the tasks and project instructions it was given for, so a change to
 * either since (another branch, a pull, a hand edit) needs a new one. The
 * loop's progress file has a hash of its own, checked for the prompts that
 * attach it, and so has each custom prompt file.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { TASK_STATUSES } from '../../common/constants/index.js';
import {
	COMPLEXITY_REPORT_FILE,
	TASKGRAPH_CONFIG_FILE,
	TASKGRAPH_LOCAL_CONFIG_FILE,
	TASKGRAPH_TASKS_FILE
} from '../../common/constants/paths.js';
import { runGitSync } from '../../common/utils/git-utils.js';
import {
	foldersToTop,
	isWithin
} from '../../common/utils/project-root-finder.js';
import { mergeMachineConfig } from '../config/services/machine-config.js';
import { readPrdSection } from '../prd/prd-coverage.js';
import { PRD_SOURCE_KEY, parsePrdSource } from '../prd/prd-sections.js';
import { normalizeDefinitionOfDone } from '../tasks/utils/acceptance-criteria.js';
import { type ApprovedPaths, fileTree, sha256 } from './loop-trust-files.js';
import { nestedInstructions } from './loop-trust-nested.js';
import {
	canonical,
	DEFAULT_PROGRESS_FILE,
	progressHash,
	progressPath,
	promptHash,
	promptPath,
	type RunFiles
} from './loop-trust-run-files.js';

interface TrustEntry {
	path: string;
	tasks: string;
	/** Hash of each progress file a run used, as the approval or the run left it */
	progress?: Record<string, string>;
	/** The same for each custom prompt file, with the files it attaches */
	prompts?: Record<string, string>;
}

const trustFile = (home: string) =>
	path.join(home, '.taskgraph', 'loop-trusted.json');

/** Entries for other projects, and older bare-path entries, are kept as they are */
function readTrusted(home: string): unknown[] {
	try {
		const list = JSON.parse(fs.readFileSync(trustFile(home), 'utf8'));
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}

/** The entry for this project, or a bare path from before entries held a hash */
function entryMatches(entry: unknown, root: string): boolean {
	return (
		entry === root ||
		(typeof entry === 'object' &&
			entry !== null &&
			(entry as TrustEntry).path === root)
	);
}

const findEntry = (home: string, root: string) =>
	readTrusted(home).find((e) => entryMatches(e, root));

/**
 * Progress marks taskgraph rewrites as work moves on, each with the values it
 * takes; any other value (text in a subtask's status, say) is hashed
 * @param doneItems - The project's Definition of Done, the only text a task's
 *   checked items can hold
 */
const progressMarks = (doneItems: Set<string>) =>
	new Map<string, (value: unknown) => boolean>([
		['status', (v) => v === 'completed' || TASK_STATUSES.includes(v as never)],
		['updatedAt', (v) => typeof v === 'string' && /^[\d:.TZ+-]*$/.test(v)],
		['checked', (v) => typeof v === 'boolean'],
		[
			'definitionOfDoneChecked',
			(v) =>
				Array.isArray(v) &&
				v.every((item) => typeof item === 'string' && doneItems.has(item))
		]
	]);

/**
 * config.json with config.local.json merged over it, as the config loader
 * does, but only when git tracks the local file: untracked, it is the
 * user's own, like `LOCAL_FILES`. A file that isn't JSON counts as missing.
 * @param tracked - From `trackedFiles`
 */
function projectConfig(
	root: string,
	tracked: (file: string) => boolean
): Record<string, any> {
	const read = (file: string) => {
		try {
			return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
		} catch {
			return null;
		}
	};
	return mergeMachineConfig<Record<string, any>>(
		read(TASKGRAPH_CONFIG_FILE),
		tracked(TASKGRAPH_LOCAL_CONFIG_FILE)
			? read(TASKGRAPH_LOCAL_CONFIG_FILE)
			: null
	);
}

/** The project's Definition of Done, from `projectConfig` */
const definitionOfDone = (config: Record<string, any>): Set<string> =>
	new Set(normalizeDefinitionOfDone(config?.global?.definitionOfDone));

/**
 * `loop.bands` and `loop.resumeMaxContextTokens`, which pick each iteration's
 * model, effort and resume, and `loop.smokeCommand`, which a run executes
 * before each done (#949); undefined when none is set
 */
function loopModelSettings(config: Record<string, any>): unknown {
	const loop = config?.loop;
	// The smoke command only joins the list when set, so approvals saved before it stay valid
	const settings = [
		loop?.bands,
		loop?.resumeMaxContextTokens,
		...(loop?.smokeCommand === undefined ? [] : [loop.smokeCommand])
	];
	return settings.some((v) => v !== undefined) ? settings : undefined;
}

/**
 * Project files outside `.claude` the loop's Claude session loads:
 * instructions and the MCP servers it starts
 */
const CLAUDE_FILES = ['CLAUDE.md', '.taskgraph/CLAUDE.md', '.mcp.json'];

/**
 * Files Claude Code loads that are normally each user's own and untracked;
 * they count only when the repository commits them
 */
const LOCAL_FILES = ['CLAUDE.local.md', '.claude/settings.local.json'];

/**
 * What else Claude Code loads from each folder above the project, up to the
 * repository's top level
 */
const FILES_ABOVE = [
	'AGENTS.md',
	'.mcp.json',
	'.claude/AGENTS.md',
	'.claude/agents',
	'.claude/commands',
	'.claude/output-styles',
	'.claude/workflows'
];

/** Whether a path exists; one that can't be read counts, and hashes as its error */
function isThere(file: string): boolean {
	try {
		fs.lstatSync(file);
		return true;
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		return code !== 'ENOENT' && code !== 'ENOTDIR';
	}
}

/** Every tag's complexity report, under each name versions have used */
const REPORTS_DIR = path.dirname(COMPLEXITY_REPORT_FILE);

/**
 * Whether git tracks a file (a path from the project), whatever its case,
 * since a case-insensitive disk opens `claude.local.md` as `CLAUDE.local.md`.
 * Asks git once, for `files`. When git fails (not installed, a repository
 * it won't use) every file counts as tracked.
 * Runs before the project is approved, so the repository's own config must
 * not name a program for git to start or a bare repository for it to use
 */
function trackedFiles(
	root: string,
	files: string[]
): (file: string) => boolean {
	try {
		const out = runGitSync(
			['ls-files', '-z', '--', ...files.map((file) => `:(icase)${file}`)],
			{ cwd: root, timeoutMs: 10000 }
		);
		const tracked = new Set(out.toLowerCase().split('\0'));
		return (file) => tracked.has(file.toLowerCase());
	} catch {
		return () => true;
	}
}

/**
 * What an approval covers: every tag's tasks, less progress marks and each tag's bookkeeping
 * `metadata`, so set-status or checking off a criterion keeps an approval;
 * with the files in `CLAUDE_FILES` (null when missing), the tracked
 * `LOCAL_FILES`, `.claude`, the Definition of Done, the loop's model
 * settings, the PRD sections tasks cite, which `show` prints with each
 * task, and the complexity reports, whose expansion prompts come with every
 * task. In a project below the repository's top level, also the
 * instructions, rules and skills of each folder above it, which Claude Code
 * loads at start, and those below the project (`nestedInstructions`). Also
 * the files those instructions import (see `fileTree`)
 * @returns The tasks, the rest, and where the rest was read from
 */
function trustParts(
	root: string,
	home: string
): { tasks: string; instructions: unknown[]; paths: ApprovedPaths } {
	const folders = foldersToTop(root);
	// Files in the home folder and above are the user's own, as Claude Code's user settings
	const above = (folders?.slice(1) ?? []).filter(
		(dir) => !isWithin(path.resolve(root, dir), home)
	);
	// Claude Code reads the local settings at the top of the repository
	const topSettings = above.length
		? `${above.at(-1)}/.claude/settings.local.json`
		: undefined;
	const tracked = folders
		? trackedFiles(root, [
				...LOCAL_FILES,
				TASKGRAPH_LOCAL_CONFIG_FILE,
				...(topSettings ? [topSettings] : []),
				...above.map((dir) => `${dir}/CLAUDE.local.md`)
			])
		: () => false;
	const config = projectConfig(root, tracked);
	const doneItems = definitionOfDone(config);
	const sources = new Set<string>();
	let text: string;
	try {
		text = fs.readFileSync(path.join(root, TASKGRAPH_TASKS_FILE), 'utf8');
	} catch {
		text = '';
	}
	try {
		const data = JSON.parse(text);
		// Only a tag's own metadata, not a tag or task that is called `metadata`
		const tags = new Set(
			data && typeof data === 'object' ? Object.values(data) : []
		);
		const marks = progressMarks(doneItems);
		text = JSON.stringify(data, function (key, value) {
			const skip =
				(key === 'metadata' && tags.has(this)) || marks.get(key)?.(value);
			if (!skip && key === PRD_SOURCE_KEY && typeof value === 'string')
				sources.add(value);
			return skip ? undefined : value;
		});
	} catch {
		// Not JSON: hash it as it is, so any change still counts
	}
	// Untracked, CLAUDE.local.md adds nothing, so approvals from before stay valid
	const local = tracked('CLAUDE.local.md') ? ['CLAUDE.local.md'] : [];
	const files = [...CLAUDE_FILES, ...local].map((file) => {
		try {
			return fs.readFileSync(path.join(root, file), 'utf8');
		} catch {
			return null;
		}
	});
	const prd = [...sources].map((s) => readPrdSection(s, root) ?? null);
	// Unset, the model settings add nothing, so approvals from before stay valid
	const models = loopModelSettings(config);
	const top = path.resolve(root, folders?.at(-1) ?? '');
	// Empty without any, so approvals from before stay valid
	const nested = nestedInstructions(root, folders && top);
	const starts = [
		'.claude',
		...above.flatMap((dir) => [
			`${dir}/CLAUDE.md`,
			...(tracked(`${dir}/CLAUDE.local.md`) ? [`${dir}/CLAUDE.local.md`] : []),
			`${dir}/.claude/CLAUDE.md`,
			`${dir}/.claude/rules`,
			`${dir}/.claude/skills`,
			// Only when there, for the same reason
			...FILES_ABOVE.map((file) => `${dir}/${file}`).filter((file) =>
				isThere(path.join(root, file))
			)
		]),
		...(topSettings &&
		tracked(topSettings) &&
		isThere(path.join(root, topSettings))
			? [topSettings]
			: []),
		...(nested ?? []),
		// Only when there: approvals from before stay valid without reports
		...(fs.existsSync(path.join(root, REPORTS_DIR)) ? [REPORTS_DIR] : [])
	];
	const read = [
		...CLAUDE_FILES,
		...LOCAL_FILES,
		TASKGRAPH_TASKS_FILE,
		TASKGRAPH_CONFIG_FILE,
		TASKGRAPH_LOCAL_CONFIG_FILE,
		REPORTS_DIR,
		...starts,
		...[...sources].flatMap((s) => parsePrdSource(s)?.path ?? [])
	];
	const paths: ApprovedPaths = {
		files: new Set(),
		trees: new Set(read.map((file) => path.resolve(root, file)))
	};
	const instructions = [
		files,
		fileTree(root, top, tracked, starts, [...CLAUDE_FILES, ...local], paths),
		[...doneItems],
		prd,
		...(models === undefined ? [] : [models]),
		// Too many files to tell: never the same, so loop asks every time
		...(nested ? [] : [randomUUID()])
	];
	return { tasks: text, instructions, paths };
}

function trustHash(root: string, home: string): string {
	const { tasks, instructions } = trustParts(root, home);
	return sha256(JSON.stringify([tasks, ...instructions]));
}

/** Hash of all an approval covers but the tasks */
export function instructionsHash(
	projectRoot: string,
	home: string = os.homedir()
): string {
	return sha256(
		JSON.stringify(
			trustParts(canonical(projectRoot), canonical(home)).instructions
		)
	);
}

/** The files an approval covers, as absolute paths, before following symlinks */
export function approvedPaths(
	projectRoot: string,
	home: string = os.homedir()
): ApprovedPaths {
	return trustParts(canonical(projectRoot), canonical(home)).paths;
}

/** Whether the progress file is as the approval, or an approved run since, left it */
export function isProgressApproved(
	projectRoot: string,
	progressFile: string,
	home: string = os.homedir()
): boolean {
	const root = canonical(projectRoot);
	const file = progressPath(root, progressFile);
	const hash = progressHash(file);
	if (hash === '') return true;
	const entry = findEntry(home, root) as TrustEntry | undefined;
	return hash !== undefined && entry?.progress?.[file] === hash;
}

/** Whether a custom prompt file is as the approval, or an approved run since, left it */
export function isPromptApproved(
	projectRoot: string,
	run: RunFiles & { prompt: string },
	home: string = os.homedir()
): boolean {
	const root = canonical(projectRoot);
	const hash = promptHash(root, run);
	if (hash === '') return true;
	const entry = findEntry(home, root) as TrustEntry | undefined;
	return (
		hash !== undefined &&
		entry?.prompts?.[promptPath(root, run.prompt)] === hash
	);
}

/** The run's files that are as approved, for `keepLoopTrust` to carry over */
export function approvedRunFiles(
	projectRoot: string,
	{ prompt, progressFile }: Required<RunFiles>
): RunFiles {
	return {
		...(isProgressApproved(projectRoot, progressFile) && { progressFile }),
		...(isPromptApproved(projectRoot, { prompt, progressFile }) && { prompt })
	};
}

export function isLoopTrusted(
	projectRoot: string,
	home: string = os.homedir()
): boolean {
	const root = canonical(projectRoot);
	const entry = findEntry(home, root);
	// A bare path from an older version holds no hash: ask again once
	return (
		(entry as TrustEntry | undefined)?.tasks ===
		trustHash(root, canonical(home))
	);
}

/**
 * Whether `go` may start without asking. A stored approval stands only for
 * a run that plans nothing new: parse-prd withdraws it when it adds tasks,
 * so a run that plans needs a yes of its own, given before it plans
 * @param plansTasks - Whether the run will have the AI plan tasks from the
 *   PRD; true when that can't be told
 */
export function isGoTrusted(
	projectRoot: string,
	plansTasks: boolean,
	home: string = os.homedir()
): boolean {
	return !plansTasks && isLoopTrusted(projectRoot, home);
}

/**
 * Approve this project's tasks and instructions, and the run's progress and
 * prompt files, as they are now
 */
export function trustLoop(
	projectRoot: string,
	home: string = os.homedir(),
	run: RunFiles = {}
): void {
	const root = canonical(projectRoot);
	updateTrusted(home, (trusted) =>
		withEntry(trusted, root, home, {
			...run,
			progressFile: run.progressFile ?? DEFAULT_PROGRESS_FILE
		})
	);
}

/**
 * The list with this project's entry for its tasks as they are now
 * @param run - Recorded as they are now too; other files keep their hash
 */
function withEntry(
	trusted: unknown[],
	root: string,
	home: string,
	run: RunFiles
): unknown[] {
	const old = trusted.find((e) => entryMatches(e, root)) as
		| Partial<TrustEntry>
		| undefined;
	const progress = { ...old?.progress };
	if (run.progressFile !== undefined) {
		const file = progressPath(root, run.progressFile);
		const hash = progressHash(file);
		if (hash) progress[file] = hash;
		else delete progress[file];
	}
	const prompts = { ...old?.prompts };
	if (run.prompt !== undefined) {
		const file = promptPath(root, run.prompt);
		const hash = promptHash(root, run);
		if (hash) prompts[file] = hash;
		else delete prompts[file];
	}
	return [
		...trusted.filter((e) => !entryMatches(e, root)),
		{
			path: root,
			tasks: trustHash(root, canonical(home)),
			...(Object.keys(progress).length ? { progress } : {}),
			...(Object.keys(prompts).length ? { prompts } : {})
		}
	];
}

/** Why an approved run stopped: `keepLoopTrust` found the approval withdrawn */
export const TRUST_LOST =
	'Approval for this project was withdrawn during the run: parse-prd, github import or research added to the tasks. Run loop again to approve the tasks as they are now.';

/**
 * Between iterations of an approved run: carry the approval over to the
 * tasks as the run left them (statuses, notes, subtasks Claude added).
 * @param run.progressFile - Carry it over to this file too: pass it only
 *   when it was approved before the run wrote to it. `run.prompt` likewise
 * @param run.instructions - From `instructionsHash` before the run. When
 *   they changed since, the approval stays as it was, so the next run asks:
 *   for a run whose work comes from containers
 * @returns false when the approval was withdrawn during the run
 */
export function keepLoopTrust(
	projectRoot: string,
	home: string = os.homedir(),
	run: RunFiles & { instructions?: string } = {}
): boolean {
	const root = canonical(projectRoot);
	let kept = false;
	updateTrusted(home, (trusted) => {
		kept = trusted.some((e) => typeof e === 'object' && entryMatches(e, root));
		const changed =
			run.instructions !== undefined &&
			run.instructions !== instructionsHash(root, home);
		return kept && !changed ? withEntry(trusted, root, home, run) : undefined;
	});
	return kept;
}

/**
 * Ask again before the next unprompted run: tasks came in from outside
 * (a PRD, GitHub issues) that the earlier approval didn't cover
 */
export function untrustLoop(
	projectRoot: string,
	home: string = os.homedir()
): void {
	const root = canonical(projectRoot);
	if (!findEntry(home, root)) return;
	updateTrusted(home, (trusted) =>
		trusted.filter((e) => !entryMatches(e, root))
	);
}

/**
 * Read, change and write the list under a lock, so a withdrawal another
 * process makes between this read and this write isn't lost
 * @param change - The new list, or undefined to leave the file as it is
 */
function updateTrusted(
	home: string,
	change: (trusted: unknown[]) => unknown[] | undefined
): void {
	const file = trustFile(home);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const release = lockTrusted(file);
	try {
		const trusted = change(readTrusted(home));
		if (!trusted) return;
		// Write beside, then rename, so a crash cannot leave half a file
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(trusted, null, 2));
		fs.renameSync(tmp, file);
	} finally {
		release();
	}
}

/** lockSync takes no retries: try every 20 ms, for up to about 2 seconds */
function lockTrusted(file: string): () => void {
	for (let tries = 1; ; tries++) {
		try {
			return lockfile.lockSync(file, { realpath: false, stale: 10_000 });
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== 'ELOCKED' || tries === 100) throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		}
	}
}
