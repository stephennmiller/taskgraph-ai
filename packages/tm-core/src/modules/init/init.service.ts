/**
 * @fileoverview `taskgraph init`: set up
 * .taskgraph/ (tasks, settings, templates), .gitignore, Git and the
 * tasks.json merge driver, the Claude Code integration, the response
 * language, the `tm` alias and the import from the upstream project.
 * Re-running it keeps every file the user already has. It prints nothing:
 * the caller shows the result.
 */

import path from 'node:path';
import {
	EXAMPLE_PRD_FILE,
	GITIGNORE_FILE,
	TASKGRAPH_CONFIG_FILE,
	TASKGRAPH_DIR,
	TASKGRAPH_DOCS_DIR,
	TASKGRAPH_LOCAL_CONFIG_FILE,
	TASKGRAPH_REPORTS_DIR,
	TASKGRAPH_STATE_FILE,
	TASKGRAPH_TASKS_DIR,
	TASKGRAPH_TASKS_FILE,
	TASKGRAPH_TEMPLATES_DIR
} from '../../common/constants/paths.js';
import { errorText } from '../../common/errors/file-errors.js';
import { TaskGraphError } from '../../common/errors/taskgraph-error.js';
import { getLogger } from '../../common/logger/index.js';
import { runGitSync } from '../../common/utils/git-utils.js';
import {
	setProjectName,
	setResponseLanguage
} from '../config/services/project-settings.js';
import {
	findOnPath,
	installMergeDriver,
	isInsideGitWorkTree,
	type MergeDriverInstallResult,
	mergeDriverCommand
} from '../git/merge-driver/merge-driver-files.js';
import { resolvesWithin } from '../migration/import-paths.js';
import {
	importUpstreamProject,
	type UpstreamImportResult
} from '../migration/upstream-import.js';
import {
	makeProjectDir,
	refuseSymlinkSync
} from '../storage/adapters/file-storage/file-operations.js';
import { readAsset } from './assets.js';
import { type InitReport, setUpClaudeCode } from './claude-code.js';
import { installFileSizeHook } from './file-size-hook.js';
import {
	ignoresLegacyTaskPaths,
	manageGitignoreFile,
	readStoreTasksInGit
} from './gitignore.js';
import {
	describeInitChanges,
	GITATTRIBUTES_FILE,
	type InitChange,
	isTrackedInGit,
	snapshotPaths,
	trackedPaths
} from './init-changes.js';
import {
	copyTemplateFile,
	createInitialStateFile,
	createInitialTasksFile,
	moveMachineSettings,
	updateConfigMaxTokens,
	updateStorageConfig
} from './project-files.js';
import { addShellAliases, aliasMissingFile } from './shell-aliases.js';

export interface InitProjectOptions {
	/** The folder to set up */
	projectRoot: string;
	/** Run `git init` when the folder isn't in a repository (default true) */
	initGit?: boolean;
	/**
	 * Commit tasks.json (default: what an earlier init chose in .gitignore,
	 * else true)
	 */
	storeTasksInGit?: boolean;
	/** Set up Claude Code's CLAUDE.md import */
	claudeCode: boolean;
	/** Add the `tm` alias to the shell startup file */
	aliases?: boolean;
	/** Written to config.json's global.responseLanguage */
	responseLanguage?: string;
	/** Written to config.json's global.projectName (default: TaskGraph) */
	projectName?: string;
	/** Install the pre-commit check for files over 5,000 tokens in .githooks/ */
	fileSizeHook?: boolean;
	/** Import the upstream project's folder after setting up */
	importUpstream?: boolean;
	/**
	 * Called with each problem as it happens, so a caller can show it even
	 * when a later step throws
	 */
	onProblem?: (problem: InitProblem) => void;
	/** The CLI script the merge driver runs when `taskgraph` isn't on PATH (default: this process's) */
	mergeDriverScript?: string;
}

/** A step that failed without stopping init, to show as it ended */
export interface InitProblem {
	level: 'warn' | 'error';
	message: string;
}

export interface InitProjectResult {
	/** The folder was a TaskGraph project before this run */
	alreadySetUp: boolean;
	/** Files and folders created or changed, for the summary */
	changes: InitChange[];
	/** Files init left alone that the user should act on */
	hints: InitChange[];
	/** What the upstream import brought, when it ran */
	imported?: UpstreamImportResult;
	problems: InitProblem[];
	/** A step failed at level `error`: init didn't finish setting up */
	failed: boolean;
}

/** What init would do, for `--dry-run` */
export interface InitPlan {
	/** `git init` would run */
	startGit: boolean;
	/** The tasks.json merge driver would be set up */
	mergeDriver: boolean;
	/** The shell startup file the `tm` alias would go in, if any */
	aliasFile: string | null;
}

/** What init writes under .taskgraph/, folders before what they hold */
const TASKGRAPH_PATHS = [
	TASKGRAPH_DIR,
	TASKGRAPH_TASKS_DIR,
	TASKGRAPH_DOCS_DIR,
	TASKGRAPH_REPORTS_DIR,
	TASKGRAPH_TEMPLATES_DIR,
	TASKGRAPH_STATE_FILE,
	TASKGRAPH_TASKS_FILE,
	TASKGRAPH_CONFIG_FILE,
	TASKGRAPH_LOCAL_CONFIG_FILE,
	EXAMPLE_PRD_FILE,
	path.join(TASKGRAPH_TEMPLATES_DIR, 'example_prd_rpg.txt'),
	path.join(TASKGRAPH_DIR, 'CLAUDE.md')
];

/**
 * What init adds to a .gitignore the project already has. One that init
 * creates gets the whole `assets/gitignore`, which ends with these lines.
 */
const TASKGRAPH_GITIGNORE_LINES = `# TaskGraph per-machine files\n${TASKGRAPH_STATE_FILE}\n${TASKGRAPH_LOCAL_CONFIG_FILE}\n`;

/** What init writes in the project root */
const ROOT_FILES = [GITIGNORE_FILE, 'CLAUDE.md'];

/**
 * Refuse a link leading out of the project; `file` is directly in the root.
 * A link to another project file is fine: CLAUDE.md -> AGENTS.md is common.
 * @throws {TaskGraphError} FILE_WRITE_ERROR
 */
function refuseLinkOutOfProject(projectRoot: string, file: string): void {
	const full = path.join(projectRoot, file);
	if (!resolvesWithin(projectRoot, full)) refuseSymlinkSync(full);
}

/**
 * Refuse every link init would write through, before it writes anything. The
 * project may be a checkout of someone else's repository, and a link there
 * could send a write anywhere the user can reach.
 * @throws {TaskGraphError} FILE_WRITE_ERROR
 */
function refuseUnsafeLinks(projectRoot: string): void {
	for (const file of TASKGRAPH_PATHS) {
		refuseSymlinkSync(path.join(projectRoot, file));
	}
	for (const file of ROOT_FILES) refuseLinkOutOfProject(projectRoot, file);
}

/** Commit tasks.json: the choice given, else an earlier init's, else yes */
export function resolveStoreTasksInGit(
	projectRoot: string,
	storeTasksInGit?: boolean
): boolean {
	return (
		storeTasksInGit ??
		readStoreTasksInGit(path.join(projectRoot, GITIGNORE_FILE)) ??
		true
	);
}

/** Whether an earlier init recorded if tasks.json goes in Git */
export function choseGitStorage(projectRoot: string): boolean {
	return (
		readStoreTasksInGit(path.join(projectRoot, GITIGNORE_FILE)) !== undefined
	);
}

/** What {@link initializeProject} would change, without changing it */
export function planInit(
	projectRoot: string,
	options: { initGit: boolean; storeTasksInGit: boolean; aliases: boolean }
): InitPlan {
	const inRepo = isInsideGitWorkTree(projectRoot);
	return {
		startGit: options.initGit && !inRepo,
		mergeDriver: options.storeTasksInGit && (options.initGit || inRepo),
		aliasFile: options.aliases ? aliasMissingFile() : null
	};
}

/**
 * Set up the Git merge driver for tasks.json in `targetDir`: the
 * .gitattributes line and this clone's git config. Git runs `taskgraph`
 * when it's on PATH, otherwise this process's script by its path.
 * @throws {NotAGitRepositoryError} Outside a Git work tree
 * @throws {TaskGraphError} When .gitattributes is a link out of the project
 */
export function setUpMergeDriver(
	targetDir: string,
	scriptPath = path.resolve(process.argv[1] ?? '')
): MergeDriverInstallResult {
	refuseLinkOutOfProject(targetDir, GITATTRIBUTES_FILE);
	const command = mergeDriverCommand({
		onPath: findOnPath('taskgraph') !== null,
		execPath: process.execPath,
		scriptPath
	});
	return installMergeDriver(targetDir, command);
}

/**
 * Set up TaskGraph in `options.projectRoot`
 * @throws {UpstreamImportError} When the upstream import can't run
 */
export function initializeProject(
	options: InitProjectOptions
): InitProjectResult {
	const targetDir = options.projectRoot;
	const log = getLogger('Init');
	const problems: InitProblem[] = [];
	const report: InitReport = (level, message) => {
		problems.push({ level, message });
		options.onProblem?.({ level, message });
	};
	try {
		refuseUnsafeLinks(targetDir);
	} catch (error) {
		if (!(error instanceof TaskGraphError)) throw error;
		report('error', error.message);
		return {
			alreadySetUp: false,
			changes: [],
			hints: [],
			problems,
			failed: true
		};
	}

	const initGit = options.initGit ?? true;
	const storeTasksInGit = resolveStoreTasksInGit(
		targetDir,
		options.storeTasksInGit
	);
	log.debug(`Initializing project in ${targetDir}`);

	// What exists before init touches anything, for the summary at the end
	const watched = trackedPaths(targetDir);
	const before = snapshotPaths(watched);

	for (const dir of [
		TASKGRAPH_DIR,
		TASKGRAPH_TASKS_DIR,
		TASKGRAPH_DOCS_DIR,
		TASKGRAPH_REPORTS_DIR,
		TASKGRAPH_TEMPLATES_DIR
	]) {
		makeProjectDir(targetDir, dir);
	}
	createInitialStateFile(targetDir, report);
	createInitialTasksFile(targetDir, report);

	copyTemplateFile('config.json', targetDir, TASKGRAPH_CONFIG_FILE, report);
	updateConfigMaxTokens(targetDir, report);
	updateStorageConfig(targetDir, report);
	// Per-machine settings an earlier release kept in the shared config.json
	// go to the gitignored config.local.json
	const movedMachineSettings = moveMachineSettings(targetDir, report);

	// Read before the rewrite: files the old unanchored lines hid show up in
	// `git status` afterwards (#1105)
	const gitignorePath = path.join(targetDir, GITIGNORE_FILE);
	const unignoresLegacyPaths = ignoresLegacyTaskPaths(gitignorePath);
	try {
		manageGitignoreFile(
			gitignorePath,
			// The user's own .gitignore gains only TaskGraph's lines; what else
			// their project ignores is theirs to choose (#1147)
			before.get(gitignorePath) == null
				? readAsset('gitignore')
				: TASKGRAPH_GITIGNORE_LINES,
			storeTasksInGit,
			// A failure throws, and the catch below reports it once
			(_level, message) => log.debug(message)
		);
	} catch (error) {
		report('error', `Failed to create .gitignore: ${errorText(error)}`);
	}

	copyTemplateFile('example_prd.txt', targetDir, EXAMPLE_PRD_FILE, report);
	copyTemplateFile(
		'example_prd_rpg.txt',
		targetDir,
		path.join(TASKGRAPH_TEMPLATES_DIR, 'example_prd_rpg.txt'),
		report
	);

	// A repository unless --no-git or there already is one
	try {
		if (initGit && !isInsideGitWorkTree(targetDir)) {
			runGitSync(['init'], { cwd: targetDir });
		}
	} catch (error) {
		const failure = error as NodeJS.ErrnoException & { stderr?: Buffer };
		report(
			'warn',
			failure.code === 'ENOENT'
				? 'Git not available, skipping repository initialization'
				: `Couldn't start a Git repository: ${failure.stderr?.toString().trim() || failure.message}`
		);
	}

	// Let Git merge tasks.json by task, so two branches that both add a task
	// don't conflict (#210). Pointless when tasks.json isn't committed.
	if (storeTasksInGit && isInsideGitWorkTree(targetDir)) {
		try {
			setUpMergeDriver(targetDir, options.mergeDriverScript);
		} catch (error) {
			report(
				'warn',
				`Couldn't set up the tasks.json merge driver: ${errorText(error)}`
			);
		}
	}

	// After `git init`, so it can set core.hooksPath
	const fileSizeHook = options.fileSizeHook
		? installFileSizeHook(targetDir, report)
		: undefined;

	if (options.claudeCode) {
		setUpClaudeCode(targetDir, report);
	}

	if (options.responseLanguage) {
		try {
			const result = setResponseLanguage(targetDir, options.responseLanguage);
			if (!result.success) throw new Error(result.error.message);
		} catch (error) {
			report('warn', `Failed to set response language: ${errorText(error)}`);
		}
	}

	const imported = options.importUpstream
		? importUpstreamProject(targetDir)
		: undefined;

	// After the import, which would replace it with the upstream project's name
	if (options.projectName !== undefined) {
		const result = setProjectName(targetDir, options.projectName);
		if (!result.success) {
			report('warn', `Failed to set project name: ${result.error.message}`);
		}
	}

	if (options.aliases) {
		const failed = addShellAliases();
		if (failed) report('warn', `Couldn't add the tm alias: ${failed}`);
	}

	const { alreadySetUp, changes } = describeInitChanges(
		targetDir,
		before,
		snapshotPaths(watched)
	);
	// Listed whether config.local.json is new or already had settings. A
	// move needs an existing config.json, so this is the first row.
	if (movedMachineSettings) {
		changes.unshift({
			path: TASKGRAPH_LOCAL_CONFIG_FILE,
			note: "this machine's settings, moved from config.json"
		});
	}
	if (fileSizeHook) changes.push(...fileSizeHook.changes);
	// .gitignore doesn't untrack a state.json an earlier init let in
	const hints = isTrackedInGit(targetDir, TASKGRAPH_STATE_FILE)
		? [
				{
					path: TASKGRAPH_STATE_FILE,
					note: 'ignored but still tracked; `git rm --cached` it'
				}
			]
		: [];
	if (fileSizeHook) hints.push(...fileSizeHook.hints);
	if (unignoresLegacyPaths) {
		hints.push({
			path: GITIGNORE_FILE,
			note: 'now ignores only `.taskgraph/tasks/`; a `tasks/` folder or `tasks.json` elsewhere is no longer ignored'
		});
	}

	return {
		alreadySetUp,
		changes,
		hints,
		imported,
		problems,
		failed: problems.some((problem) => problem.level === 'error')
	};
}
