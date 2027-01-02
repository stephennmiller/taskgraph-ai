/**
 * @fileoverview The `taskgraph` Commander program and the run around it:
 * update check, parse, and the one-time notices after it.
 *
 * `--version`, bare `taskgraph` and the top-level help screen never get here;
 * scripts/dev.js answers them before this module loads (#248).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
	isTaskGraphProject,
	PROJECT_ROOT_ENV,
	projectHasTagSync,
	resolveProjectRoot,
	stripTerminalControls,
	TASK_PRIORITIES,
	TASKGRAPH_VERSION,
	takeMergeDriverOffer,
	takeMigrationNotice
} from '@tm/core';
import { Command, Help, type HelpConfiguration } from 'commander';
import { registerAllCommands } from './command-registry.js';
import { formatHelp } from './ui/formatters/help-formatters.js';
import { theme, withCode } from './ui/theme.js';
import {
	checkForUpdate,
	displayUpgradeNotification,
	performAutoUpdate,
	restartWithNewVersion
} from './utils/auto-update/index.js';
import {
	autoUpdateSkipReason,
	isAutoInstallEnabled
} from './utils/auto-update/policy.js';
import { DAILY_COMMANDS_HINT } from './utils/command-guesses.js';
import {
	describeCommanderError,
	displayError,
	printError,
	writeError
} from './utils/error-handler.js';
import { refuseIssueMixup } from './utils/issue-mixup.js';
import {
	printErrorAsJsonOnExit,
	wantsJsonOutput
} from './utils/json-output.js';
import { typedOldShortFlagHint } from './utils/old-short-flags.js';

const RUNS_WITHOUT_PROJECT = new Set([
	'init',
	'help',
	'completion',
	// Git runs the merge driver from the repository root, which may not be
	// the project root
	'merge-driver',
	'doctor',
	// Installs the CLI itself; it doesn't read a project's tasks
	'upgrade',
	// Runs init itself when the folder isn't a project yet
	'go'
]);

/** `update 3 -p high`: -p is --project, so the priority was read as a folder */
function priorityAsProjectHint(
	command: Command,
	value: unknown
): string | undefined {
	return command.options.some((option) => option.long === '--priority') &&
		TASK_PRIORITIES.some((priority) => priority === value)
		? `-p means --project; write \`--priority ${value}\` in full`
		: undefined;
}

/**
 * Stop a command that needs a project when it runs outside one.
 *
 * Without this check each command failed in its own way, after a stack of
 * "Configuration file not found" warnings, and `list`, `next` and `tags`
 * left an empty .taskgraph folder behind that made the next command think
 * the folder was a project.
 *
 * @param _hookedCommand - The program
 * @param actionCommand - The command about to run
 */
function requireProject(_hookedCommand: Command, actionCommand: Command) {
	let topLevel = actionCommand;
	while (topLevel.parent?.parent) topLevel = topLevel.parent;
	const names = [topLevel.name(), ...topLevel.aliases()];
	if (names.some((name) => RUNS_WITHOUT_PROJECT.has(name))) return;

	// An explicit tasks file means the caller has said where the project is
	if (actionCommand.getOptionValueSource('file') === 'cli') return;

	// With globals: `tags` parses --project for its subcommands
	const projectOption = actionCommand.optsWithGlobals().project;
	const explicitRoot =
		typeof projectOption === 'string' ? path.resolve(projectOption) : null;

	// The same root the command will use: --project, else
	// TASKGRAPH_PROJECT_ROOT, else the one found from here
	const root = resolveProjectRoot(explicitRoot ?? undefined);
	if (isTaskGraphProject(root)) return;

	if (explicitRoot) {
		printError(
			`No TaskGraph project at ${explicitRoot}`,
			// An old script's `loop -p tdd` or `add-subtask -p 5` lands here (#882);
			// a real folder means the caller meant --project
			(fs.existsSync(explicitRoot)
				? undefined
				: (priorityAsProjectHint(actionCommand, projectOption) ??
					typedOldShortFlagHint(topLevel.name(), 'p'))) ??
				'Run `taskgraph init` in that folder to set one up'
		);
	} else if (process.env[PROJECT_ROOT_ENV]?.trim()) {
		printError(
			`No TaskGraph project at ${root}, which ${PROJECT_ROOT_ENV} names`,
			`Unset ${PROJECT_ROOT_ENV}, or point it at your project`
		);
	} else {
		printError(
			'No TaskGraph project in this folder',
			'Run `taskgraph init` to set one up, or cd into your project'
		);
	}
	process.exit(1);
}

/**
 * Stop `add-task -t 'Fix login'`, where `-t` was `--title` until it meant
 * `--tag` everywhere (#1155), unless the value is one of the project's tags.
 * The command would refuse the tag too; this names the long form to write
 * instead, before any AI call.
 *
 * @param _hookedCommand - The program
 * @param actionCommand - The command about to run
 */
function refuseOldShortTag(_hookedCommand: Command, actionCommand: Command) {
	const { tag, project } = actionCommand.opts();
	const hint = typedOldShortFlagHint(actionCommand.name(), 't');
	if (!hint || typeof tag !== 'string') return;
	// `analyze-complexity -t 7 --tag feature`: Commander keeps the last value,
	// so the old -t value would be dropped without a word
	if (process.argv.some((arg) => /^--tag(=|$)/.test(arg))) {
		printError('-t and --tag both name a tag', hint);
		process.exit(1);
	}
	if (projectHasTagSync(tag, typeof project === 'string' ? project : undefined))
		return;
	printError(`Tag "${tag}" not found`, hint);
	process.exit(1);
}

/** Below this many columns for descriptions, each goes under its flag */
const MIN_HELP_COLUMN = 24;

/**
 * Commander stops wrapping descriptions once fewer than 40 columns are left
 * beside the flags, so a 60-column terminal got lines of 128
 */
const NARROW_HELP: HelpConfiguration = {
	minWidthToWrap: 20,
	formatItem(term, termWidth, description, helper) {
		const width = helper.helpWidth ?? 80;
		if (!description || width - termWidth - 4 >= MIN_HELP_COLUMN) {
			return Help.prototype.formatItem.call(
				helper,
				term,
				termWidth,
				description,
				helper
			);
		}
		const indent = ' '.repeat(6);
		return `  ${term}\n${indent}${helper
			.boxWrap(description, width - indent.length)
			.replaceAll('\n', `\n${indent}`)}`;
	}
};

/**
 * Build the `taskgraph` program with every command registered
 */
export function setupCLI(): Command {
	const program = new Command()
		.name('taskgraph')
		.description('AI-driven development task management')
		.version(process.env.TM_PUBLIC_VERSION || 'unknown')
		.helpCommand(false);

	// The program's own help is the grouped screen; subcommands keep
	// Commander's
	const originalHelpInformation = program.helpInformation.bind(program);
	program.helpInformation = function (this: Command) {
		if (this.parent && this.parent !== program) {
			return originalHelpInformation();
		}
		console.log(formatHelp());
		return '';
	};

	program.on('option:unknown', function (this: Command, unknownOption) {
		const commandName = this.name() || 'unknown';
		printError(
			`Unknown option '${unknownOption}'`,
			`Run \`taskgraph ${commandName} --help\` to see its options`
		);
		process.exit(1);
	});

	// `help tags use` walks to `tags use` and prints its help; bare `help`
	// prints the grouped screen
	program
		.command('help [command...]')
		.description('Show help information')
		.action((names: string[]) => {
			let target = program;
			for (const [i, name] of names.entries()) {
				const sub = target.commands.find(
					(c) => c.name() === name || c.aliases().includes(name)
				);
				if (!sub) {
					const safe = (text: string) =>
						stripTerminalControls(text, { singleLine: true });
					const parent = safe(names.slice(0, i).join(' '));
					printError(
						`Unknown command '${safe(names.slice(0, i + 1).join(' '))}'`,
						parent
							? `Run \`taskgraph ${parent} --help\` to see its commands`
							: DAILY_COMMANDS_HINT
					);
					process.exit(1);
				}
				target = sub;
			}
			target.help();
		});

	registerAllCommands(program);

	// Commander's own parse errors (unknown command, missing argument) read
	// like every other error. Commands added with addCommand() don't inherit
	// output settings, so apply them to the whole tree. The same for the -h
	// row, which Commander words `display help for command`.
	const styleCommands = (command: Command, commandPath: string) => {
		command.helpOption('-h, --help', 'Show help');
		command.configureHelp(NARROW_HELP);
		command.configureOutput({
			// No leading blank line: printError doesn't start with one (#928)
			outputError: (text, write) =>
				writeError(
					describeCommanderError(text, commandPath || undefined, command.args),
					(line) => write(`${line}\n`)
				)
		});
		for (const sub of command.commands) {
			styleCommands(
				sub,
				commandPath ? `${commandPath} ${sub.name()}` : sub.name()
			);
		}
	};
	styleCommands(program, '');

	// Runs before every subcommand's action, nested ones included
	program.hook('preAction', requireProject);
	program.hook('preAction', refuseOldShortTag);
	program.hook('preAction', refuseIssueMixup);

	return program;
}

/**
 * Run one `taskgraph` command
 *
 * @param argv - The full process.argv
 */
export async function runCLI(argv: string[] = process.argv): Promise<void> {
	const startedAt = Date.now();
	try {
		// `completion` output is usually redirected into a file, so nothing else
		// may be printed to stdout before or after it
		// The merge driver runs inside `git merge`: no update check, no notices
		// A --json / --format json run prints only its JSON on stdout, for a
		// script or agent to parse
		const printsOnlyItsOwnOutput =
			['completion', 'merge-driver'].includes(argv[2]) ||
			wantsJsonOutput(argv.slice(2));
		if (wantsJsonOutput(argv.slice(2))) printErrorAsJsonOnExit();
		// `upgrade` installs itself. A startup install would run twice.
		const explicitUpgrade = argv[2] === 'upgrade';
		// Notify only, unless the user opted in. Never install or ask from a
		// script, CI, JSON, or a process `loop` started.
		if (!explicitUpgrade && autoUpdateSkipReason({ argv }) === null) {
			const updateInfo = await checkForUpdate(TASKGRAPH_VERSION);
			if (updateInfo.needsUpdate) {
				const install = isAutoInstallEnabled();
				displayUpgradeNotification(
					updateInfo.currentVersion,
					updateInfo.latestVersion,
					updateInfo.highlights,
					{ hint: !install }
				);
				if (
					install &&
					(await performAutoUpdate(updateInfo.latestVersion, { argv }))
				) {
					// The restarted process runs the user's command
					restartWithNewVersion(argv);
					return;
				}
				// If the update fails, carry on with the current version
			}
		}

		// --no-banner is read by scripts/dev.js, not a Commander option
		const program = setupCLI();
		let project: string | undefined;
		program.hook('preAction', (_program, command) => {
			const given = command.optsWithGlobals().project;
			// Now, not at the end: `go` changes the working directory
			if (typeof given === 'string') project = path.resolve(given);
		});
		await program.parseAsync(argv.filter((arg) => arg !== '--no-banner'));

		if (printsOnlyItsOwnOutput) return;
		if (takeMigrationNotice()) {
			console.log(
				theme.muted(
					'TaskGraph now keeps a separate task list per tag; use --tag to work in one'
				)
			);
		}
		if (await takeMergeDriverOffer(startedAt, project)) {
			console.log(
				theme.muted(
					withCode(
						'Run `taskgraph init --merge-driver` once, or merges can conflict in tasks.json'
					)
				)
			);
		}
	} catch (error) {
		displayError(error);
	}
}
