/**
 * @fileoverview `taskgraph init`: set up TaskGraph in the current folder
 * through tm-core's initializeProject. Asks whether to store tasks in Git
 * (unless --yes or --git-tasks/--no-git-tasks answer it) and, inside another
 * project, whether to make a separate one (unless --separate does);
 * everything else takes its default or a flag, then it prints a summary.
 * `init --merge-driver` only sets up the tasks.json merge driver.
 */

import path from 'node:path';
import {
	checkUpstreamImport,
	findInitFolderIssue,
	findInvalidRulesProfiles,
	findProjectRoot,
	type InitProblem,
	initializeProject,
	isTaskGraphProject,
	planInit,
	RULE_PROFILES,
	resolveStoreTasksInGit,
	setUpMergeDriver,
	UPSTREAM_DIR,
	UPSTREAM_IMPORT_FLAG,
	UPSTREAM_IMPORT_OPTION,
	UPSTREAM_NAME,
	UpstreamImportError
} from '@tm/core';
import chalk from 'chalk';
import { Command, Option } from 'commander';
import { displayPath } from '../completion/install.js';
import { displayInitBanner } from '../ui/components/brand-banner.component.js';
import {
	formatInitDryRun,
	formatInitSummary
} from '../ui/formatters/init-summary-formatters.js';
import { terminalSafe } from '../ui/formatters/markdown-formatters.js';
import { formatMergeDriverSetup } from '../ui/formatters/merge-driver-formatters.js';
import { formatUpstreamImport } from '../ui/formatters/upstream-import-formatters.js';
import { theme } from '../ui/theme.js';
import { confirm } from '../utils/confirm.js';
import { displayError, printError } from '../utils/error-handler.js';
import { isGoStep } from '../utils/go-step.js';
import { describeInitFolderIssue } from '../utils/init-folder.js';

interface InitCommandOptions {
	yes?: boolean;
	name?: string;
	description?: string;
	rules?: string[];
	claude?: boolean;
	mcp?: boolean;
	dryRun?: boolean;
	separate?: boolean;
	aliases?: boolean;
	git?: boolean;
	gitTasks?: boolean;
	mergeDriver?: boolean;
	fileSizeHook?: boolean;
	[UPSTREAM_IMPORT_OPTION]?: boolean;
}

/** Ctrl-C at a prompt */
class InitCancelled extends Error {}

const answerLine = (question: string, yes: boolean) =>
	`${theme.brand(question)} ${yes ? chalk.green('✓') : chalk.dim('–')} ${chalk.dim(yes ? 'Yes' : 'No')}`;

/** One step init couldn't finish, shown as it happens */
const printInitProblem = (problem: InitProblem) => {
	if (problem.level === 'error') {
		console.error(chalk.red('✗'), chalk.red(terminalSafe(problem.message)));
	} else {
		console.warn(
			chalk.yellow('!'),
			chalk.yellow(terminalSafe(problem.message))
		);
	}
};

export class InitCommand extends Command {
	constructor(name?: string) {
		super(name || 'init');

		// --skip-install, --version and --author are accepted so old
		// scripts keep working. Nothing reads them: InitCommandOptions omits
		// them, and initializeProject has no version, author or install step.
		this.description('Set up TaskGraph in this project')
			.optionsGroup('Tasks:')
			.option('-y, --yes', 'Skip the question and use the defaults')
			.option('--git-tasks', 'Keep tasks in Git')
			.option('--no-git-tasks', 'Keep tasks out of Git')
			.optionsGroup('Git:')
			.option('--git', 'Start a Git repository')
			.option('--no-git', "Don't start a Git repository")
			.option('--merge-driver', 'Only set up Git to merge tasks.json by task')
			.option(
				'--file-size-hook',
				'Add a pre-commit hook that blocks files over 5,000 tokens'
			)
			.optionsGroup('Claude Code:')
			.option('--claude', 'Set up the Claude Code integration (the default)')
			.option('--no-claude', 'Skip the Claude Code integration')
			.option('--mcp', 'Also add the TaskGraph MCP server to .mcp.json')
			.option(
				'--rules <rules...>',
				'Rule profiles to install (claude; comma or space separated)'
			)
			.optionsGroup('Project:')
			.option('--name <name>', 'Project name')
			.option('-d, --description <description>', 'Project description')
			.option('--aliases', 'Add the tm alias to your shell startup file')
			.option('--no-aliases', "Don't add the tm alias (the default)")
			.option(
				'--separate',
				'Set up a project of its own inside another TaskGraph project'
			)
			.option('--dry-run', 'Show what would change, then change nothing')
			.option(
				UPSTREAM_IMPORT_FLAG,
				`Import a ${UPSTREAM_NAME} project (${UPSTREAM_DIR}/)`
			)
			.addOption(
				new Option('--version <version>', 'Project version')
					.default('0.1.0')
					.hideHelp()
			)
			.addOption(new Option('--author <author>', 'Author name').hideHelp())
			.addOption(
				new Option('--skip-install', 'Skip installing dependencies').hideHelp()
			);
		// The built-in -h is created with no group, so it would sit alone
		// under "Options:". Making it here puts it in Project.
		this.helpOption('-h, --help', 'display help for command');
		this.action(async (options: InitCommandOptions) => {
			try {
				await this.executeCommand(options);
			} catch (error) {
				// displayError exits 1; only Ctrl-C at a prompt gets here
				if (!(error instanceof InitCancelled)) return displayError(error);
				console.log(theme.muted('\nCancelled; nothing changed'));
				process.exitCode = 130;
			}
		});
	}

	private async executeCommand(options: InitCommandOptions): Promise<void> {
		if (options.mergeDriver) {
			this.setUpMergeDriverOnly();
			return;
		}

		// Space or comma separated; only claude is supported
		const rules = (options.rules ?? [])
			.flatMap((rule) => rule.split(','))
			.map((rule) => rule.trim())
			.filter(Boolean);
		const invalid = findInvalidRulesProfiles(rules);
		if (invalid.length > 0) {
			printError(
				`"${terminalSafe(invalid.join(', '))}" isn't a rule profile`,
				`TaskGraph supports Claude Code only; use \`--rules ${RULE_PROFILES.join(',')}\``
			);
			process.exit(1);
		}
		if (options.mcp && options.claude === false) {
			printError(
				'--mcp writes Claude Code’s .mcp.json, so it needs the Claude Code integration',
				'Drop --no-claude, or drop --mcp'
			);
			process.exit(1);
		}

		const projectRoot = process.cwd();
		const skipPrompts = Boolean(
			options.yes || (options.name && options.description)
		);
		const hasTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
		if (
			!(await this.checkFolder(
				projectRoot,
				options.separate === true,
				hasTerminal && !skipPrompts
			))
		) {
			return;
		}
		const importUpstream = Boolean(options[UPSTREAM_IMPORT_OPTION]);
		if (importUpstream) {
			try {
				checkUpstreamImport(projectRoot);
			} catch (error) {
				if (!(error instanceof UpstreamImportError)) throw error;
				printError(error.message, error.hint);
				process.exit(1);
			}
		}

		const askGitTasks = !skipPrompts && options.gitTasks === undefined;
		if (askGitTasks && !hasTerminal) {
			printError(
				'init needs a terminal to ask whether to store tasks in Git',
				`Run \`taskgraph init${options.separate ? ' --separate' : ''} --yes\`, or add \`--git-tasks\` or \`--no-git-tasks\``
			);
			process.exit(1);
		}

		// `taskgraph go` runs init as a step and prints what comes next itself
		const goStep = isGoStep();
		// The banner welcomes a first run in a terminal. A re-run, a dry run, a
		// pipe and a `go` step start with the result (#1147)
		if (
			process.stdout.isTTY &&
			!options.dryRun &&
			!goStep &&
			!isTaskGraphProject(projectRoot)
		) {
			displayInitBanner();
		}

		// No flag: keep what an earlier init chose, else store tasks in Git
		const gitTasksDefault = resolveStoreTasksInGit(
			projectRoot,
			options.gitTasks
		);
		// Git storage is the one question (#883); the rest take their defaults,
		// which the summary says how to change
		const answers = {
			initGit: options.git ?? true,
			storeTasksInGit: askGitTasks
				? await askStoreTasksInGit(gitTasksDefault)
				: gitTasksDefault,
			// No responseLanguage: config.json starts in English, and a re-run
			// keeps what `taskgraph lang` set
			claudeCode: options.claude !== false,
			// The shell startup file is outside the project: only --aliases
			aliases: options.aliases === true
		};

		if (options.dryRun) {
			const plan = planInit(projectRoot, answers);
			console.log(
				formatInitDryRun({
					importFrom: importUpstream ? UPSTREAM_DIR : undefined,
					startGit: plan.startGit,
					mergeDriver: plan.mergeDriver,
					storeTasksInGit: answers.storeTasksInGit,
					aliasFile: plan.aliasFile && displayPath(plan.aliasFile),
					claudeCode: answers.claudeCode,
					mcp: options.mcp === true,
					fileSizeHook: options.fileSizeHook === true
				})
			);
			return;
		}

		// Each problem prints as it happens, so a later step that throws
		// doesn't hide the warnings before it
		const result = initializeProject({
			projectRoot,
			...answers,
			projectName: options.name,
			mcp: options.mcp === true,
			fileSizeHook: options.fileSizeHook === true,
			importUpstream,
			onProblem: printInitProblem
		});

		// The errors printed as they happened; a summary would read as success
		if (result.failed) {
			printError(
				"Init didn't finish; see the errors above",
				'Fix the cause and run `taskgraph init` again; it keeps what is already set up'
			);
			process.exitCode = 1;
			return;
		}

		if (result.imported) {
			console.log(
				`${formatUpstreamImport({
					result: result.imported,
					changes: [...result.changes, ...result.hints].filter(
						(change) => change.path !== '.taskgraph/'
					)
				})}\n`
			);
			return;
		}
		console.log(
			formatInitSummary({
				folder: terminalSafe(path.basename(projectRoot)),
				changes: result.changes,
				hints: result.hints,
				alreadySetUp: result.alreadySetUp,
				claudeCode: answers.claudeCode,
				resultOnly: goStep
			})
		);
	}

	/**
	 * Whether to set up a project in `projectRoot`. Inside another project
	 * that takes --separate or a yes; in the home folder or the filesystem
	 * root it exits 1.
	 */
	private async checkFolder(
		projectRoot: string,
		separate: boolean,
		canAsk: boolean
	): Promise<boolean> {
		const issue = findInitFolderIssue(projectRoot);
		if (!issue) return true;
		const inside = issue.reason === 'inside-project';
		if (inside && separate) return true;
		const { message, hint } = describeInitFolderIssue(issue, 'init');
		if (inside && canAsk) {
			console.log(message);
			return confirm(
				'Make a separate project here?',
				'Cancelled; nothing changed'
			);
		}
		printError(message, hint);
		process.exit(1);
	}

	private setUpMergeDriverOnly(): void {
		const root = findProjectRoot() || process.cwd();
		try {
			console.log(formatMergeDriverSetup(setUpMergeDriver(root)));
		} catch (error) {
			if ((error as Error)?.name === 'NotAGitRepositoryError') {
				printError(
					"This folder isn't in a Git repository",
					'Run `git init` first, then `taskgraph init --merge-driver`'
				);
			} else {
				printError(
					`Couldn't set up the tasks.json merge driver: ${terminalSafe((error as Error).message)}`
				);
			}
			process.exit(1);
		}
	}
}

/**
 * Ask whether to store tasks in Git, starting on the current choice.
 * @throws {InitCancelled} On Ctrl-C
 */
async function askStoreTasksInGit(defaultYes: boolean): Promise<boolean> {
	const { default: inquirer } = await import('inquirer');
	const ask = inquirer.createPromptModule({ clearPromptOnDone: true });
	const question = 'Store tasks in Git (tasks.json and tasks/ directory)?';
	try {
		const { answer } = await ask<{ answer: boolean }>([
			{
				type: 'confirm',
				name: 'answer',
				message: question,
				default: defaultYes
			}
		]);
		console.log(`${answerLine(question, answer)}\n`);
		return answer;
	} catch (error) {
		if ((error as Error)?.name === 'ExitPromptError') throw new InitCancelled();
		throw error;
	}
}
