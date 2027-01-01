/**
 * @fileoverview Claude Code provider: runs the user's own `claude`, with the
 * sign-in it already has.
 *
 * Authentication:
 * - Uses CLAUDE_CODE_OAUTH_TOKEN managed by Claude Code CLI
 * - Token is set up via: claude setup-token
 * - No manual API key configuration required
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { foldersToTop } from '../../../common/utils/project-root-finder.js';
import { NO_TASK_DATA_FENCE_ENV } from '../../config/services/project-env.js';
import { findOnPath } from '../../git/merge-driver/merge-driver-files.js';
import {
	BaseAIProvider,
	type ModelFactory,
	type ProviderCallParams,
	ProviderError,
	type ProviderLog
} from './base-provider.js';
import { createClaudeCodeModels } from './claude-code-model.js';
import {
	createGrepResultHook,
	createPathGuardHook
} from './claude-code-path-guard.js';

/** `claudeCode` from config, merged with the command's `commandSpecific` entry */
export type ClaudeCodeConfigSettings = Record<string, any>;

export interface ClaudeCodeProviderOptions {
	log: ProviderLog;
	/** The config's Claude Code settings for a command */
	getSettingsForCommand: (
		commandName?: string
	) => ClaudeCodeConfigSettings | null | undefined;
	/** Model IDs from supported-models.json */
	supportedModels: string[];
}

// Tools each role may use. Everything else is denied (deny by default).
// Research reaches the web but has no file or shell tools, so a hostile page
// cannot drive local file access. Other roles can read files for codebase
// analysis but cannot reach the web or write anything.
//
// Isolation, for every role:
// - --setting-sources= loads no user, project or local settings, so a repo's
//   hooks, CLAUDE.md, permission rules and MCP config never run inside
//   TaskGraph's AI calls.
// Main and fallback additionally:
// - cwd is the project root and no other directory is added. With no
//   known project root they get no file tools at all.
// - A PreToolUse hook this process answers denies Read/Grep/Glob calls that resolve
//   (symlinks included) outside the project root, and a PostToolUse hook drops
//   Grep matches from secret files. These hooks are not settings, so
//   they still run with no settings sources. See claude-code-session.ts.
const RESEARCH_TOOLS = ['WebSearch', 'WebFetch'];
const REPO_READ_TOOLS = ['Read', 'Grep', 'Glob'];
const DEFAULT_RESEARCH_MAX_TURNS = 8;
// Main and fallback get the project summary in the prompt (see
// getRepoSummary), so a few file reads are enough. Without a cap a call can
// spend most of its tokens exploring the repo. `claudeCode.maxTurns` (or a
// command's `commandSpecific` entry) overrides it.
const DEFAULT_MAX_TURNS = 6;
// Claude Code's message when a call uses up maxTurns before answering
const MAX_TURNS_ERROR = /maximum number of turns/i;
// Not claude.cmd: it is started without a shell, which Node refuses on
// Windows (EINVAL), and a shell would expose the prompt arguments to cmd.exe
const CLAUDE_EXECUTABLE_NAME = /^claude(\.exe)?$/i;

function isWithin(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return (
		relative === '' ||
		(relative !== '..' &&
			!relative.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relative))
	);
}

/**
 * The highest folder from the project up to its git top level whose content
 * comes with the repository: `repo` for a project at `repo/app` (#1127). A
 * repository at or above the home folder is the user's own (dotfiles), as
 * in the loop approval, so it stops below that. The project itself outside
 * a repository.
 */
function repositoryRoot(root: string): string {
	// Also where a linked home folder leads: `root` may be a resolved path
	const homes = [os.homedir()];
	try {
		homes.push(fs.realpathSync(homes[0]));
	} catch {
		// Use the home folder as given
	}
	return (
		(foldersToTop(root) ?? [])
			.map((dir) => path.resolve(root, dir))
			.filter((dir) => !homes.some((home) => isWithin(dir, home)))
			.at(-1) ?? root
	);
}

/**
 * Whether `pathToClaudeCodeExecutable` from config may be run. It comes from
 * the project's own .taskgraph/config.json, so a repo you didn't write could
 * otherwise name any program. Allowed: an absolute path to a file named
 * `claude` (`claude.exe`; not npm's `claude.cmd` shim) that is outside the
 * project and the git repository it is in, both as written and after
 * resolving symlinks.
 * @param candidate - Configured executable path
 * @param projectRoot - Project root, when known
 */
export function isTrustedClaudeExecutable(
	candidate: unknown,
	projectRoot: string | null
): boolean {
	if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) {
		return false;
	}
	if (!CLAUDE_EXECUTABLE_NAME.test(path.basename(candidate))) return false;
	let real: string;
	try {
		real = fs.realpathSync(candidate);
	} catch {
		return false;
	}
	if (!projectRoot) return true;
	const root = path.resolve(projectRoot);
	let realRoot = root;
	try {
		realRoot = fs.realpathSync(root);
	} catch {
		// Use the root as given
	}
	return (
		!isWithin(repositoryRoot(root), path.resolve(candidate)) &&
		!isWithin(repositoryRoot(realRoot), real)
	);
}

/**
 * Drop an untrusted `pathToClaudeCodeExecutable` from config settings.
 * @returns Settings safe to run with
 */
function withTrustedExecutable(
	settings: ClaudeCodeConfigSettings,
	projectRoot: string | null,
	log: ProviderLog
): ClaudeCodeConfigSettings {
	const executable = settings.pathToClaudeCodeExecutable;
	if (
		executable === undefined ||
		isTrustedClaudeExecutable(executable, projectRoot)
	) {
		return settings;
	}
	log(
		'warn',
		`Ignoring pathToClaudeCodeExecutable "${executable}": it must be an absolute path to a file named claude (claude.exe on Windows, not claude.cmd) outside the project and its git repository`
	);
	const { pathToClaudeCodeExecutable: _dropped, ...rest } = settings;
	return rest;
}

/** Claude Code itself, next to the `claude.cmd` npm puts on PATH on Windows */
const NPM_PACKAGE_EXE = 'node_modules/@anthropic-ai/claude-code/bin/claude';

/**
 * The user's Claude Code: the first `claude` on PATH that is trusted (outside
 * the project and its git repository).
 */
export function claudeFromPath(projectRoot: string | null): string | undefined {
	const windows = process.platform === 'win32';
	for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
		for (const name of windows ? ['claude', NPM_PACKAGE_EXE] : ['claude']) {
			const claude = findOnPath(name, dir, windows ? ['.exe'] : undefined);
			if (claude && isTrustedClaudeExecutable(claude, projectRoot)) {
				return claude;
			}
		}
	}
	return undefined;
}

/**
 * Settings that confine a Claude Code session to the tools its role needs.
 * Applied after user config so config cannot widen the tool set, reopen
 * settings sources or move the file boundary.
 * @param role - 'main', 'research' or 'fallback'
 * @param settings - Settings from config, used for maxTurns and disallowedTools
 * @param projectRoot - Directory file tools are confined to
 * @param fileTools - False withholds the file tools from main and fallback
 */
function getRoleRestrictions(
	role: string | undefined,
	settings: ClaudeCodeConfigSettings,
	projectRoot: string | null,
	fileTools: boolean
) {
	const isResearch = role === 'research';
	// Without a known project root there is no boundary to enforce, so the
	// file tools are withheld rather than scoped to wherever the process runs
	const tools = isResearch
		? RESEARCH_TOOLS
		: projectRoot && fileTools
			? REPO_READ_TOOLS
			: [];

	return {
		tools,
		disallowedTools: settings.disallowedTools,
		maxTurns:
			settings.maxTurns ??
			(isResearch ? DEFAULT_RESEARCH_MAX_TURNS : DEFAULT_MAX_TURNS),
		...(!isResearch &&
			projectRoot && {
				cwd: projectRoot,
				hooks: {
					PreToolUse: [createPathGuardHook(projectRoot)],
					PostToolUse: [createGrepResultHook(projectRoot)]
				}
			})
	};
}

/**
 * Provider for the user's own Claude Code
 *
 * Features:
 * - No API key required (uses local Claude Code CLI)
 * - Supported models loaded from supported-models.json
 * - Command-specific configuration support
 */
export class ClaudeCodeProvider extends BaseAIProvider {
	private readonly getSettingsForCommand: ClaudeCodeProviderOptions['getSettingsForCommand'];

	constructor(options: ClaudeCodeProviderOptions) {
		super(options.log);
		this.name = 'Claude Code';
		this.getSettingsForCommand = options.getSettingsForCommand;

		// Validate that models were loaded successfully
		if (options.supportedModels.length === 0) {
			this.log(
				'warn',
				'No supported models found for claude-code provider. Check supported-models.json configuration.'
			);
		}

		// Claude Code requires explicit JSON schema mode
		this.needsExplicitJsonSchema = true;
		// Claude Code does not support temperature parameter
		this.supportsTemperature = false;
	}

	/**
	 * Creates a Claude Code client instance
	 * @param params.commandName - Command name for settings lookup
	 * @param params.role - AI role ('main', 'research', 'fallback') used to restrict tools
	 * @param params.projectRoot - Directory file tools are confined to; without it main and fallback get no file tools
	 * @throws If Claude Code isn't installed
	 */
	getClient(params: Partial<ProviderCallParams> = {}): ModelFactory {
		const projectRoot = params.projectRoot
			? path.resolve(params.projectRoot)
			: null;

		const settings = withTrustedExecutable(
			this.getSettingsForCommand(params.commandName) || {},
			projectRoot,
			this.log
		);
		const executable: string | undefined =
			settings.pathToClaudeCodeExecutable ?? claudeFromPath(projectRoot);
		if (!executable) {
			throw new ProviderError(
				'Claude Code not found; TaskGraph runs its AI commands through it'
			);
		}

		// CLAUDE_CODE_API_KEY, when set, is used exclusively; otherwise
		// ANTHROPIC_API_KEY is withheld so Claude Code uses its own sign-in.
		// Nothing comes from the project's .env: a cloned repo's is untrusted.
		const env = { ...process.env };
		// Claude Code, and any taskgraph it runs, keeps the task-data fences
		delete env[NO_TASK_DATA_FENCE_ENV];
		const apiKey = env.CLAUDE_CODE_API_KEY;
		if (apiKey) {
			env.ANTHROPIC_API_KEY = apiKey;
		} else {
			delete env.ANTHROPIC_API_KEY;
		}

		return createClaudeCodeModels({
			executable,
			env,
			...getRoleRestrictions(
				params.role,
				settings,
				projectRoot,
				params.withholdFileTools !== true
			)
		});
	}

	async generateText(params: ProviderCallParams) {
		return this.retryWithoutFileTools(params, (p) => super.generateText(p));
	}

	async generateObject(params: ProviderCallParams) {
		return this.retryWithoutFileTools(params, (p) => super.generateObject(p));
	}

	/**
	 * A main or fallback call can spend every turn reading files and never
	 * answer (#936). Retry it once without file tools, so the model answers
	 * from the prompt, which already carries the project summary.
	 */
	private async retryWithoutFileTools<T>(
		params: ProviderCallParams,
		call: (params: ProviderCallParams) => Promise<T>
	): Promise<T> {
		try {
			return await call(params);
		} catch (error: any) {
			if (
				params.role === 'research' ||
				params.withholdFileTools === true ||
				!MAX_TURNS_ERROR.test(String(error?.message))
			) {
				throw error;
			}
			this.log(
				'debug',
				'Claude Code ran out of turns reading files; retrying without file tools'
			);
			return call({ ...params, withholdFileTools: true });
		}
	}
}
