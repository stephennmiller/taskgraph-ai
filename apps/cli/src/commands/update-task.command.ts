/**
 * @fileoverview `taskgraph update <id>` (rewrite one task with the AI, or
 * with --append add the AI's notes to it) and `taskgraph update --from`
 * (rewrite every unfinished task from an ID on). `update-task` stays as a
 * hidden alias for scripts (#882). Thin layer over tm-core's
 * tasks.updateWithPrompt() and tasks.updateFrom(), which save under the
 * tasks.json lock without dropping changes made while the AI was writing.
 */

import {
	createTmCore,
	exitOnStopSignals,
	normalizeTaskId,
	type Task,
	type UpdateHooks
} from '@tm/core';
import chalk from 'chalk';
import { Command } from 'commander';
import type { Ora } from 'ora';
import { fit, terminalSafe } from '../ui/formatters/markdown-formatters.js';
import {
	formatFieldsSet,
	formatNotesAdded,
	formatNothingToUpdate,
	formatTasksToUpdate,
	formatTasksUpdated,
	formatTaskUpdated
} from '../ui/formatters/task-update-formatters.js';
import { formatUsageLine } from '../ui/formatters/usage-formatters.js';
import { createSpinner } from '../ui/spinner.js';
import { theme } from '../ui/theme.js';
import { noticeOldAlias } from '../utils/alias-notice.js';
import { confirm } from '../utils/confirm.js';
import { displayCommandHeader } from '../utils/display-helpers.js';
import {
	aiErrorHint,
	displayError,
	printError
} from '../utils/error-handler.js';
import { isTaskIdToken, rejectDifferentId } from '../utils/id-argument.js';
import { getProjectRoot } from '../utils/project-root.js';
import { projectOption, tagOption } from '../utils/shared-options.js';
import {
	legacyFileOption,
	otherTasksFileError
} from '../utils/tasks-file-option.js';

interface CommonOptions {
	file?: string;
	prompt?: string;
	research?: boolean;
	tag?: string;
	project?: string;
}

interface UpdateTaskCommandOptions extends CommonOptions {
	id?: string;
	append?: boolean;
	title?: string;
	priority?: string;
	testStrategy?: string;
	assignee?: string;
}

export interface UpdateCommandOptions extends UpdateTaskCommandOptions {
	from?: string;
}

/** The muted usage line, or nothing without usage */
function printUsage(telemetry: Parameters<typeof formatUsageLine>[0]) {
	const usage = formatUsageLine(telemetry);
	if (usage) console.log(`\n${theme.muted(usage)}`);
}

/**
 * Run one update: the header, a spinner while the AI writes, warnings above
 * it, and the error printed once
 */
async function runUpdate(
	command: string,
	options: CommonOptions,
	work: (
		tmCore: Awaited<ReturnType<typeof createTmCore>>,
		tag: string,
		hooks: UpdateHooks & { startSpinner: (text: string) => void },
		stopSpinner: () => void
	) => Promise<void>
): Promise<void> {
	const fileError = otherTasksFileError(options.file, command, options.project);
	if (fileError) displayError(fileError);
	const projectRoot = getProjectRoot(options.project);
	let spinner: Ora | undefined;
	// A line printed while the spinner runs would be drawn over
	const print = (line: string) => {
		spinner?.clear();
		console.log(line);
		spinner?.render();
	};
	const stopSpinner = () => {
		spinner?.stop();
		spinner = undefined;
	};
	try {
		const tmCore = await createTmCore({ projectPath: projectRoot });
		const tag = options.tag || tmCore.config.getActiveTag();
		displayCommandHeader({ tag, projectRoot });
		// A stopped update leaves no Claude running (#1121)
		await exitOnStopSignals(() =>
			work(
				tmCore,
				tag,
				{
					onWarning: (message) =>
						print(`${chalk.yellow('⚠')} ${terminalSafe(message)}`),
					onDebug: (message) => print(theme.muted(terminalSafe(message))),
					startSpinner: (text) => {
						spinner = createSpinner(text).start();
					}
				},
				stopSpinner
			)
		);
	} catch (error: any) {
		stopSpinner();
		displayError(error, { hint: error?.hint ?? aiErrorHint(error) });
	}
}

/**
 * The task ID and prompt from `[id] [prompt...]`, --id and --prompt.
 * `update 3` and `update --id=3` mean the same. With --id, words that are
 * not a task ID are the prompt (`update --id=3 add rate limits`). A second,
 * different ID exits 1. Prompt words and --prompt together exit 1.
 */
function idAndPrompt(
	command: string,
	idArg: string | undefined,
	promptWords: string[],
	options: UpdateTaskCommandOptions
): { id: string | undefined; prompt: string | undefined } {
	let words = promptWords;
	let id = options.id ?? idArg;
	if (options.id !== undefined && idArg !== undefined) {
		if (isTaskIdToken(idArg)) {
			if (idArg !== options.id) {
				rejectDifferentId(
					idArg,
					options.id,
					`taskgraph ${command} ${terminalSafe(options.id)} --prompt="what changed"`
				);
			}
			id = options.id;
		} else {
			words = [idArg, ...promptWords];
			id = options.id;
		}
	}
	if (words.length > 0 && options.prompt !== undefined) {
		printError(
			'Give the prompt as words or --prompt, not both',
			`Try \`taskgraph ${command} ${terminalSafe(id ?? '3')} --prompt="what changed"\``
		);
		process.exit(1);
	}
	return {
		id: id && normalizeTaskId(id),
		prompt: words.length > 0 ? words.join(' ') : options.prompt
	};
}

/**
 * Rewrite one task with the AI, add notes with --append, or set --title,
 * --priority, --test-strategy and --assignee without it (before the AI
 * call, when there is one)
 */
async function updateOne(
	command: string,
	id: string | undefined,
	prompt: string | undefined,
	options: UpdateTaskCommandOptions
): Promise<void> {
	if (!id) {
		printError(
			'Missing task ID',
			`Try \`taskgraph ${command} 3 --prompt="what changed"\``
		);
		process.exit(1);
	}
	const { title, priority, testStrategy, assignee } = options;
	const setsField = [title, priority, testStrategy, assignee].some(
		(value) => value !== undefined
	);
	if (!prompt && !setsField) {
		printError(
			'Missing prompt',
			`Try \`taskgraph ${command} ${terminalSafe(id)} --prompt="what changed"\``
		);
		process.exit(1);
	}

	await runUpdate(command, options, async (tmCore, tag, hooks, stop) => {
		const { update: result } = await tmCore.tasks.updateTask(
			{
				id,
				prompt,
				title,
				priority,
				testStrategy,
				assignee,
				research: options.research,
				append: options.append,
				tag
			},
			{
				...hooks,
				onEdited: (edited) =>
					console.log(
						formatFieldsSet(
							{ id, title: edited.title },
							{
								renamed: title !== undefined,
								priority: priority !== undefined ? edited.priority : undefined,
								testStrategy: testStrategy !== undefined,
								...(assignee !== undefined && { assignee: edited.assignee })
							}
						)
					),
				onAiCall: ([task]) =>
					hooks.startSpinner(
						`Updating task ${terminalSafe(task.id)}: ${fit(terminalSafe(task.title), 50)}${options.research ? ' (with research)' : ''}`
					)
			}
		);
		if (!result) return;
		stop();
		const { task } = result;
		if (result.skipped === 'done') {
			printError(
				`Task ${terminalSafe(task.id)} is done, so it can't be updated`,
				`Run \`taskgraph set-status ${terminalSafe(task.id)} pending\` first`
			);
			process.exitCode = 1;
			return;
		}
		console.log(
			options.append
				? formatNotesAdded(
						{ kind: 'task', id: task.id, title: task.title },
						result.appended ?? ''
					)
				: formatTaskUpdated(task)
		);
		printUsage(result.telemetryData);
	});
}

/** Hidden alias of `update <id>` */
export class UpdateTaskCommand extends Command {
	constructor(name?: string) {
		super(name || 'update-task');

		this.description('Alias of update <id>')
			.argument('[id]', 'Task ID to update, e.g. 3 or 3.2 (same as --id)')
			.argument('[prompt...]', 'What to change; several words need no quotes')
			.addOption(legacyFileOption())
			.option('-i, --id <id>', 'The same as the [id] argument')
			.option('--prompt <text>', 'The same as the [prompt] argument')
			.option(
				'-r, --research',
				'Use the research model, which can search the web'
			)
			.option(
				'--append',
				'Append timestamped notes to its details instead of rewriting it'
			)
			.option('--title <text>', 'Set its title; no prompt needed')
			.option(
				'--priority <level>',
				'Set its priority: low, medium, high or critical; no prompt needed'
			)
			.option(
				'--test-strategy <text>',
				'Set how to check it is done; no prompt needed'
			)
			.option(
				'--assignee <login>',
				"GitHub or GitLab login, or Jira name, of who the task is for ('' clears it); no prompt needed"
			)
			.addOption(tagOption())
			.addOption(projectOption())
			.action(
				async (
					idArg: string | undefined,
					promptWords: string[],
					options: UpdateTaskCommandOptions
				) => {
					const { id, prompt } = idAndPrompt(
						'update-task',
						idArg,
						promptWords,
						options
					);
					await updateOne('update-task', id, prompt, options);
				}
			);
		noticeOldAlias(this, 'update');
	}

	static register(program: Command, name?: string): UpdateTaskCommand {
		const command = new UpdateTaskCommand(name);
		program.addCommand(command, { hidden: true });
		return command;
	}
}

export class UpdateCommand extends Command {
	constructor(name?: string) {
		super(name || 'update');

		this.description('Update one task, or --from an ID onwards')
			.argument(
				'[id]',
				'Task ID to update, e.g. 3 or 3.2 (same as --id). Or use --from'
			)
			.argument('[prompt...]', 'What to change; several words need no quotes')
			.addOption(legacyFileOption())
			.option('-i, --id <id>', 'The same as the [id] argument')
			.option(
				'--from <id>',
				'Update every unfinished task with ID >= this one, without asking'
			)
			.option('--prompt <text>', 'The same as the [prompt] argument')
			.option(
				'-r, --research',
				'Use the research model, which can search the web'
			)
			.option(
				'--append',
				'One task: append timestamped notes to its details instead of rewriting it'
			)
			.option('--title <text>', 'One task: set its title; no prompt needed')
			.option(
				'--priority <level>',
				'One task: set its priority (low, medium, high, critical); no prompt needed'
			)
			.option(
				'--test-strategy <text>',
				'One task: set how to check it is done; no prompt needed'
			)
			.option(
				'--assignee <login>',
				"One task: GitHub or GitLab login, or Jira name, of who it is for ('' clears it); no prompt needed"
			)
			.addOption(tagOption())
			.addOption(projectOption())
			.addHelpText(
				'after',
				`
Examples:
  $ taskgraph update 3 --prompt='what changed'
  $ taskgraph update --id=3 --prompt='what changed'
  $ taskgraph update 3 --title='Check that heading levels are in order'
  $ taskgraph update 3 --priority=high
`
			)
			.action(
				async (
					idArg: string | undefined,
					promptWords: string[],
					options: UpdateCommandOptions
				) => {
					const { id, prompt } = idAndPrompt(
						'update',
						idArg,
						promptWords,
						options
					);
					if (id !== undefined && options.from !== undefined) {
						printError(
							'Give a task ID or --from, not both',
							`\`taskgraph update ${terminalSafe(id)}\` updates one task; \`--from=${terminalSafe(options.from)}\` updates it and every later one`
						);
						process.exit(1);
					}
					if (id !== undefined) {
						await updateOne('update', id, prompt, options);
						return;
					}
					await this.executeCommand({ ...options, prompt });
				}
			);
	}

	private async executeCommand(options: UpdateCommandOptions): Promise<void> {
		// Forgetting the ID is an easy slip, so without --from the update asks
		const everyTask = options.from === undefined;
		const from = options.from ?? '1';
		const oneTask = (
			['append', 'title', 'priority', 'testStrategy', 'assignee'] as const
		).find((name) => options[name] !== undefined);
		if (oneTask) {
			const flag = oneTask.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
			printError(
				`--${flag} works on one task`,
				`Try \`taskgraph update ${terminalSafe(from)} ${oneTask === 'append' ? '--append ' : ''}--prompt="what changed"\``
			);
			process.exit(1);
		}
		if (!options.prompt) {
			printError(
				'Missing prompt',
				`Try \`taskgraph update ${everyTask ? '3' : `--from=${terminalSafe(from)}`} --prompt="what changed"\``
			);
			process.exit(1);
		}
		if (everyTask && !(process.stdin.isTTY && process.stdout.isTTY)) {
			printError(
				'Choose which tasks to update',
				'Use `taskgraph update <id>`, or `--from <id>` for it and every later task'
			);
			process.exit(1);
		}

		await runUpdate('update', options, async (tmCore, tag, hooks, stop) => {
			const result = await tmCore.tasks.updateFrom(
				{
					from,
					prompt: options.prompt as string,
					research: options.research,
					tag
				},
				{
					...hooks,
					...(everyTask && {
						confirm: (tasks: Task[]) => {
							console.log(formatTasksToUpdate(tasks));
							return confirm(
								tasks.length === 1
									? 'Rewrite this unfinished task with the AI?'
									: `Rewrite these ${tasks.length} unfinished tasks with the AI?`,
								'Cancelled; no tasks changed'
							);
						}
					}),
					onAiCall: (tasks) =>
						hooks.startSpinner(
							`Updating ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'} from ID ${terminalSafe(from)}${options.research ? ' (with research)' : ''}…`
						)
				}
			);
			stop();
			if (result.cancelled) return;
			if (result.sentCount === 0) {
				console.log(formatNothingToUpdate(terminalSafe(from)));
				return;
			}
			console.log(formatTasksUpdated(result.updatedTasks));
			printUsage(result.telemetryData);
			// Tasks were sent and none changed: the AI returned none of them
			if (result.updatedTasks.length === 0) process.exitCode = 1;
		});
	}

	static register(program: Command, name?: string): UpdateCommand {
		const command = new UpdateCommand(name);
		program.addCommand(command);
		return command;
	}
}
