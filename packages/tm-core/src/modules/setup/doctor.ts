/**
 * @fileoverview `taskgraph doctor`: checks that each setup step worked.
 * Setup is several steps (npm install, `init`, two `/plugin` commands),
 * and a missing one otherwise shows up only when a
 * slash command fails mid-conversation.
 *
 * Returns data only; the CLI words it. Claude Code is asked through its own
 * CLI (`claude --version`, `claude auth status`, `claude plugin list`), so
 * the checks follow wherever it keeps its settings. Without a `claude` on
 * PATH, the copy bundled with the Agent SDK is asked instead, since AI
 * commands run with that one too.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
	NODE_VERSION_RANGE,
	TASKGRAPH_VERSION
} from '../../common/constants/index.js';
import {
	isTaskGraphProject,
	resolveProjectRoot
} from '../../common/utils/project-root-finder.js';
import { bundledClaudeBinary } from '../ai/providers/claude-code.js';
import { missingMergeDrivers } from '../git/merge-driver/merge-driver-files.js';
import { setUpMergeDriver } from '../init/init.service.js';
import {
	checkDataFiles,
	type DoctorFinding,
	type DoctorRepair,
	repairTasks
} from './doctor-data.js';
import { checkJira } from './doctor-jira.js';
import { checkOldMcpServer } from './old-mcp-server.js';
import { readPluginManifest } from './plugin-manifest.js';
import { satisfiesMinimum } from './version-range.js';

export type DoctorCheckName =
	| 'node'
	| 'claude'
	| 'signed-in'
	| 'project'
	/** config.json, config.local.json, state.json, tasks.json and archive.json parse */
	| 'data-files'
	/** Every tag's statuses, priorities, IDs and dependencies */
	| 'tasks'
	/** `.gitattributes` routes tasks.json to the merge driver this clone's git config defines */
	| 'merge-driver'
	/** An entry in .mcp.json for the MCP server TaskGraph had before 0.65.0; left out when there is none */
	| 'mcp-server'
	/** The Jira project config.json names can be opened; left out when it names none */
	| 'jira'
	| 'plugin';

/** `skip`: not checked (it depends on a failed check), or optional and unset */
export type DoctorStatus = 'pass' | 'fail' | 'skip';

export type DoctorProblem =
	/** Node, or this CLI for the installed plugin, is older than needed */
	| 'too-old'
	| 'not-found'
	| 'signed-out'
	/** The optional plugin isn't installed in Claude Code */
	| 'not-installed'
	| 'disabled'
	/** This clone has no merge driver for the `.gitattributes` line */
	| 'not-set-up'
	/** What the entry starts is gone from TaskGraph */
	| 'removed'
	/** Jira couldn't be reached, or the account can't open the project */
	| 'unreachable'
	/** A data file doesn't parse, or the tasks break a rule: see `findings` */
	| 'invalid';

export interface DoctorCheck {
	name: DoctorCheckName;
	status: DoctorStatus;
	/** What was found: a version, a path */
	detail?: string;
	problem?: DoctorProblem;
	/** The range a `too-old` check needed */
	required?: string;
	/** Claude Code: only the copy bundled with the Agent SDK was found, not one on PATH */
	bundled?: boolean;
	/** `data-files` and `tasks`: each thing wrong, left after any repair */
	findings?: DoctorFinding[];
	/** `jira`: why it failed, and how to fix it */
	reason?: { message: string; fix?: string };
	/** `tasks` with `fix`: what was changed in tasks.json */
	repaired?: DoctorRepair[];
	/** `tasks`, `merge-driver` or `mcp-server` with `fix`: why nothing was repaired */
	repairError?: string;
	/** `merge-driver` with `fix`: doctor just set it up; `mcp-server`: took the entry out */
	fixed?: boolean;
}

export interface DoctorReport {
	checks: DoctorCheck[];
	/** The taskgraph CLI version the checks ran with */
	cliVersion: string;
	/** No check failed (with `fix`: none still fails after the repair) */
	ok: boolean;
}

/** Runs a command; resolves with its stdout, or null if it didn't run or failed */
export type CommandRunner = (
	command: string,
	args: string[],
	cwd: string
) => Promise<string | null>;

export interface DoctorOptions {
	/** Project root; defaults to TASKGRAPH_PROJECT_ROOT, then the one found from cwd */
	projectPath?: string;
	nodeVersion?: string;
	cliVersion?: string;
	run?: CommandRunner;
	/** The Claude Code bundled with the Agent SDK, null for none; defaults to the installed one */
	bundledClaude?: string | null;
	/** Injectable for tests */
	checkJira?: typeof checkJira;
	/** Repair what has one safe answer: tasks.json, the merge driver, an old MCP entry (`doctor --fix`) */
	fix?: boolean;
}

/** The plugin's id in `claude plugin list` starts with its name */
const PLUGIN_ID_PREFIX = 'taskgraph@';
const COMMAND_TIMEOUT_MS = 15_000;

/**
 * Runs commands with a deadline. A command that exits non-zero still gives
 * its stdout (`claude auth status` exits 1 when signed out); one that can't
 * start, or runs past the deadline, gives null. At the deadline execFile
 * kills the command and closes its output pipes, so nothing can hang doctor.
 */
export function createCommandRunner(
	timeoutMs: number = COMMAND_TIMEOUT_MS
): CommandRunner {
	return (command, args, cwd) =>
		new Promise((resolve) => {
			// npm installs `claude` as a .cmd shim, which Windows runs only
			// through a shell. The arguments are fixed strings, so the shell
			// sees nothing from the user; one string avoids Node's DEP0190.
			// A full path (the bundled claude.exe) runs directly, so cmd.exe
			// never parses its spaces, `&` or `%`
			const windows = process.platform === 'win32' && !path.isAbsolute(command);
			execFile(
				windows ? [command, ...args].join(' ') : command,
				windows ? [] : args,
				{
					cwd,
					timeout: timeoutMs,
					shell: windows,
					windowsHide: true,
					// Don't let cmd.exe run a claude.cmd planted in the project
					env: windows
						? { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' }
						: process.env
				},
				(error, stdout) => {
					if (!error) return resolve(stdout);
					const exitedNonZero = typeof error.code === 'number' && !error.killed;
					resolve(exitedNonZero && stdout ? stdout : null);
				}
			);
		});
}

function parseJson(text: string | null): unknown {
	if (text === null) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function checkNode(version: string): DoctorCheck {
	const ok = satisfiesMinimum(version, NODE_VERSION_RANGE);
	return ok
		? { name: 'node', status: 'pass', detail: version }
		: {
				name: 'node',
				status: 'fail',
				detail: version,
				problem: 'too-old',
				required: NODE_VERSION_RANGE
			};
}

function checkProject(root: string): DoctorCheck {
	return isTaskGraphProject(root)
		? { name: 'project', status: 'pass', detail: root }
		: { name: 'project', status: 'fail', detail: root, problem: 'not-found' };
}

/** `2.1.309 (Claude Code)` → `2.1.309` */
function checkClaude(
	versionOutput: string | null,
	bundled: boolean
): DoctorCheck {
	if (versionOutput === null) {
		return { name: 'claude', status: 'fail', problem: 'not-found' };
	}
	const version = versionOutput.trim().split(/\s+/)[0];
	return {
		name: 'claude',
		status: 'pass',
		detail: version || undefined,
		...(bundled && { bundled })
	};
}

function checkSignedIn(statusOutput: string | null): DoctorCheck {
	const status = parseJson(statusOutput) as { loggedIn?: unknown } | undefined;
	if (typeof status?.loggedIn !== 'boolean') {
		return { name: 'signed-in', status: 'skip' };
	}
	return status.loggedIn
		? { name: 'signed-in', status: 'pass' }
		: { name: 'signed-in', status: 'fail', problem: 'signed-out' };
}

interface ListedPlugin {
	id?: unknown;
	enabled?: unknown;
	installPath?: unknown;
	/** Set instead of installPath for a plugin loaded in place from its marketplace folder */
	readFromFolder?: unknown;
	/** The project a `project` or `local` scope install belongs to */
	projectPath?: unknown;
}

/** The folder the plugin loads from, if `claude plugin list` names one */
function pluginFolder(plugin: ListedPlugin): string | null {
	if (typeof plugin.installPath === 'string') return plugin.installPath;
	if (typeof plugin.readFromFolder === 'string') return plugin.readFromFolder;
	return null;
}

function checkPlugin(
	listOutput: string | null,
	cliVersion: string,
	root: string
): DoctorCheck {
	const listed = parseJson(listOutput);
	if (!Array.isArray(listed)) return { name: 'plugin', status: 'skip' };
	// One entry per scope it's installed at; project and local installs count
	// only in their own project, and an enabled one decides
	const candidates = (listed as ListedPlugin[]).filter(
		(entry) =>
			typeof entry?.id === 'string' &&
			entry.id.startsWith(PLUGIN_ID_PREFIX) &&
			(typeof entry.projectPath !== 'string' ||
				samePath(entry.projectPath, root))
	);
	const plugin =
		candidates.find((entry) => entry.enabled !== false) ?? candidates[0];
	// The CLI works without the plugin, so a missing one is not a failure (#1147)
	if (!plugin) {
		return { name: 'plugin', status: 'skip', problem: 'not-installed' };
	}
	const folder = pluginFolder(plugin);
	const manifest = folder ? readPluginManifest(folder) : null;
	const detail = manifest?.version;
	if (plugin.enabled === false) {
		return { name: 'plugin', status: 'fail', detail, problem: 'disabled' };
	}
	const range = manifest?.cliRange;
	if (range && !satisfiesMinimum(cliVersion, range)) {
		return {
			name: 'plugin',
			status: 'fail',
			detail,
			problem: 'too-old',
			required: range
		};
	}
	return { name: 'plugin', status: 'pass', detail };
}

/** The ways Claude Code may have written a project path: as given, real, with / */
function pathForms(dir: string): string[] {
	let real = dir;
	try {
		real = fs.realpathSync(dir);
	} catch {
		// Keep the path as given
	}
	return [...new Set([dir, real].flatMap((p) => [p, p.replace(/\\/g, '/')]))];
}

function samePath(a: string, b: string): boolean {
	const forms = new Set(pathForms(b));
	return pathForms(a).some((form) => forms.has(form));
}

/**
 * The `data-files` and `tasks` checks. With `fix`, findings marked fixable
 * are repaired first, but only when every data file parses: a file doctor
 * couldn't read is never rewritten.
 */
async function checkData(root: string, fix: boolean): Promise<DoctorCheck[]> {
	let data = checkDataFiles(root);
	let repaired: DoctorRepair[] | undefined;
	let repairError: string | undefined;
	if (fix && data.tasks?.findings.some((finding) => finding.fixable)) {
		if (data.unreadable.length > 0) {
			repairError = `${data.unreadable[0].file} has to be fixed first`;
		} else {
			try {
				repaired = await repairTasks(root);
				data = checkDataFiles(root);
			} catch (error) {
				repairError = (error as Error).message;
			}
		}
	}
	const files: DoctorCheck =
		data.unreadable.length > 0
			? {
					name: 'data-files',
					status: 'fail',
					problem: 'invalid',
					findings: data.unreadable
				}
			: { name: 'data-files', status: 'pass', detail: String(data.read) };
	if (!data.tasks) return [files, { name: 'tasks', status: 'skip' }];
	const { findings, taskCount, tagCount } = data.tasks;
	return [
		files,
		{
			name: 'tasks',
			status: findings.length > 0 ? 'fail' : 'pass',
			detail: `${taskCount} in ${tagCount} ${tagCount === 1 ? 'tag' : 'tags'}`,
			...(findings.length > 0 && { problem: 'invalid' as const, findings }),
			...(repaired && { repaired }),
			...(repairError !== undefined && { repairError })
		}
	];
}

/**
 * `.gitattributes` names the TaskGraph merge driver but this clone's git
 * config doesn't define it, so git merges tasks.json line by line (#1192).
 * `fix` sets it up as `init --merge-driver` does.
 */
function checkMergeDriver(root: string, fix: boolean): DoctorCheck {
	const missing = missingMergeDrivers(root);
	if (missing === null) return { name: 'merge-driver', status: 'skip' };
	if (missing.length === 0) return { name: 'merge-driver', status: 'pass' };
	if (fix) {
		try {
			const { attributes } = setUpMergeDriver(root);
			if (missingMergeDrivers(root)?.length === 0) {
				return {
					name: 'merge-driver',
					status: 'pass',
					fixed: true,
					// The committed file changed too, so say so (#1192 review)
					...((attributes === 'created' || attributes === 'updated') && {
						detail: `${attributes} .gitattributes`
					})
				};
			}
		} catch (error) {
			return {
				name: 'merge-driver',
				status: 'fail',
				problem: 'not-set-up',
				repairError: (error as Error).message
			};
		}
	}
	return { name: 'merge-driver', status: 'fail', problem: 'not-set-up' };
}

/**
 * Check Node, Claude Code and its sign-in, the project and its data files
 * and tasks (doctor-data.ts), its merge driver and the plugin. Checks that
 * need Claude Code are skipped when it's missing.
 */
export async function runDoctor(
	options: DoctorOptions = {}
): Promise<DoctorReport> {
	const run = options.run ?? createCommandRunner();
	const cliVersion = options.cliVersion ?? TASKGRAPH_VERSION;
	const root = path.resolve(resolveProjectRoot(options.projectPath));
	const inProject = isTaskGraphProject(root);
	// Project settings can enable or disable the plugin, so ask from the project
	const cwd = inProject ? root : process.cwd();

	const ask = (command: string) =>
		Promise.all([
			run(command, ['--version'], cwd),
			run(command, ['auth', 'status', '--json'], cwd),
			run(command, ['plugin', 'list', '--json'], cwd)
		]);
	let answers = await ask('claude');
	let bundled = false;
	if (answers[0] === null) {
		const binary =
			options.bundledClaude === undefined
				? bundledClaudeBinary()
				: options.bundledClaude;
		if (binary) {
			answers = await ask(binary);
			bundled = true;
		}
	}
	const [claudeVersion, authStatus, pluginList] = answers;
	const claude = checkClaude(claudeVersion, bundled);
	const claudeFound = claude.status === 'pass';

	const checks: DoctorCheck[] = [
		checkNode(options.nodeVersion ?? process.versions.node),
		claude,
		claudeFound
			? checkSignedIn(authStatus)
			: { name: 'signed-in', status: 'skip' },
		checkProject(root),
		...(inProject
			? await checkData(root, options.fix === true)
			: ([
					{ name: 'data-files', status: 'skip' },
					{ name: 'tasks', status: 'skip' }
				] satisfies DoctorCheck[])),
		inProject
			? checkMergeDriver(root, options.fix === true)
			: { name: 'merge-driver', status: 'skip' },
		...(inProject ? checkOldMcpServer(root, options.fix === true) : []),
		...(inProject ? await (options.checkJira ?? checkJira)(root) : []),
		claudeFound
			? checkPlugin(pluginList, cliVersion, root)
			: { name: 'plugin', status: 'skip' }
	];
	return {
		checks,
		cliVersion,
		ok: checks.every((check) => check.status !== 'fail')
	};
}
