/**
 * @fileoverview `taskgraph add-task`: add a task, given as a title
 * (`add-task 'Fix the login bug'`, no AI call) or written by the AI from
 * `--prompt`. `--batch` adds a list of tasks from a JSON file, as written.
 * Thin layer over tm-core's tasks.add() and tasks.addMany(), which save under the
 * tasks.json lock without dropping changes made while the AI was writing.
 */

import { type AddTaskResult, createTmCore, exitOnStopSignals } from '@tm/core';
import chalk from 'chalk';
import { Command } from 'commander';
import type { Ora } from 'ora';
import { terminalSafe } from '../ui/formatters/markdown-formatters.js';
import { formatResearchContext } from '../ui/formatters/research-formatters.js';
import {
	formatTaskCreated,
	formatTasksCreated
} from '../ui/formatters/task-created-formatters.js';
import { formatUsageLine } from '../ui/formatters/usage-formatters.js';
import { createSpinner } from '../ui/spinner.js';
import { theme } from '../ui/theme.js';
import { displayCommandHeader } from '../utils/display-helpers.js';
import {
	aiErrorHint,
	displayError,
	printError
} from '../utils/error-handler.js';
import { pickValue } from '../utils/id-argument.js';
import { typedOldShortFlagHint } from '../utils/old-short-flags.js';
import { getProjectRoot } from '../utils/project-root.js';
import { projectOption, tagOption } from '../utils/shared-options.js';
import {
	legacyFileOption,
	otherTasksFileError
} from '../utils/tasks-file-option.js';
import { readTextSource, SourceTooLargeError } from '../utils/text-source.js';

export interface AddTaskCommandOptions {
	file?: string;
	batch?: string;
	prompt?: string;
	title?: string;
	description?: string;
	details?: string;
	testStrategy?: string;
	dependencies?: string;
	discoveredFrom?: string;
	priority?: string;
	research?: boolean;
	ac?: string[];
	assignee?: string;
	tag?: string;
	project?: string;
}

/** A list this long is a mistake, such as the wrong file */
const MAX_BATCH_BYTES = 1024 * 1024;

const BATCH_HELP = `
Example file for --batch:
  {
    "tasks": [
      {
        "id": "login-api",
        "title": "Add the login endpoint",
        "description": "POST /login returns a session cookie",
        "acceptanceCriteria": ["Returns 401 on a bad password"]
      },
      {
        "title": "Build the login page",
        "dependencies": ["login-api"],
        "priority": "high"
      }
    ]
  }

Only title is required; details and testStrategy work too. A dependency is an
id from the file or the ID of a task you already have. Saved tasks get the next
free IDs. If anything is wrong, nothing is added.
`;

/** The ✓ line, dependency rows and next step for a saved task */
function formatAdded(result: AddTaskResult): string {
	return formatTaskCreated({
		id: result.task.id,
		title: result.task.title,
		priority: result.task.priority,
		dependencies: result.dependencies,
		discoveredFrom: result.discoveredFrom
	});
}

export class AddTaskCommand extends Command {
	constructor(name?: string) {
		super(name || 'add-task');

		this.description('Add a task; --prompt has the AI write it')
			.argument('[title...]', 'Task title, saved as written (no AI call)')
			.addOption(legacyFileOption())
			.option(
				'--prompt <prompt>',
				'What the task should do; the AI writes the fields you leave out'
			)
			.option('--title <title>', 'The same as the [title] argument')
			.option('-d, --description <description>', 'Task description')
			.option('--details <details>', 'Implementation details')
			.option('--test-strategy <text>', 'How to check the task is done')
			.option(
				'--dependencies <dependencies>',
				'Tasks this one depends on, comma separated'
			)
			.option(
				'--discovered-from <id>',
				'Task you found this work while doing; links them without blocking'
			)
			.option(
				'--priority <priority>',
				'high, medium or low (default medium, unless your config sets one)'
			)
			.option(
				'-r, --research',
				'With --prompt: use the research model, which can search the web'
			)
			.option(
				'--ac <criterion>',
				'An acceptance criterion; repeat for more (set-status --check ticks them)',
				(value: string, previous: string[] = []) => [...previous, value]
			)
			.option(
				'--assignee <login>',
				'GitHub or GitLab login, or Jira name, of who the task is for'
			)
			.option(
				'--batch <file>',
				'Add every task in a JSON file, as written (- for stdin)'
			)
			.addOption(tagOption())
			.addOption(projectOption())
			.addHelpText('after', BATCH_HELP)
			.action(async (words: string[], options: AddTaskCommandOptions) => {
				if (options.batch !== undefined) {
					await this.addBatch(options.batch, words, options);
					return;
				}
				// These words may be the rest of a prompt typed without quotes;
				// --title still goes with --prompt
				if (words.length > 0 && options.prompt !== undefined) {
					printError(
						`add-task takes a title or --prompt, not both: "${terminalSafe(words.join(' '))}"`,
						"Quote the prompt: `taskgraph add-task --prompt='Add a health check'`"
					);
					process.exit(1);
				}
				const title = pickValue(
					words.join(' ') || undefined,
					options.title,
					{ name: 'the title', flag: '--title' },
					'add-task'
				);
				await exitOnStopSignals(() =>
					this.executeCommand({ ...options, title })
				);
			});
	}

	private async addBatch(
		file: string,
		words: string[],
		options: AddTaskCommandOptions
	): Promise<void> {
		const { batch: _batch, tag, project, ...others } = options;
		if (words.length > 0 || Object.keys(others).length > 0) {
			printError(
				'--batch takes the tasks from its file, so only --tag and --project go with it',
				'Put the title and the other fields in the file'
			);
			process.exit(1);
		}
		let json: string;
		try {
			json = await readTextSource(file, MAX_BATCH_BYTES);
		} catch (error: any) {
			printError(
				error instanceof SourceTooLargeError
					? 'The task list is over 1 MB'
					: `Couldn't read ${terminalSafe(file)}: ${error.code ?? error.message}`,
				'Check the path, or pipe the list in with `--batch -`'
			);
			process.exit(1);
		}
		try {
			const projectRoot = getProjectRoot(project);
			const tmCore = await createTmCore({ projectPath: projectRoot });
			const target = tag || tmCore.config.getActiveTag();
			if (displayCommandHeader({ tag: target, projectRoot })) console.log();
			const { tasks } = await tmCore.tasks.addMany(json, {
				tag: target,
				onWarning: (message) =>
					console.log(`${chalk.yellow('⚠')} ${terminalSafe(message)}`)
			});
			console.log(formatTasksCreated(tasks));
		} catch (error: any) {
			displayError(error, { hint: error?.hint });
		}
	}

	private async executeCommand(options: AddTaskCommandOptions): Promise<void> {
		if (!options.prompt && !options.title?.trim()) {
			printError(
				'add-task needs a title, or --prompt for the AI to write the task',
				// `add-task -t auth -d '...'`: -t was --title before #1155
				typedOldShortFlagHint('add-task', 't') ??
					"Try `taskgraph add-task 'Fix the login bug'`"
			);
			process.exit(1);
		}

		const fileError = otherTasksFileError(
			options.file,
			'add-task',
			options.project
		);
		if (fileError) displayError(fileError);
		const projectRoot = getProjectRoot(options.project);

		let spinner: Ora | undefined;
		// A line printed while the spinner runs would be drawn over
		const print = (line: string) => {
			if (spinner?.isSpinning) {
				spinner.clear();
				console.log(line);
				spinner.render();
			} else {
				console.log(line);
			}
		};
		try {
			const tmCore = await createTmCore({ projectPath: projectRoot });
			const tag = options.tag || tmCore.config.getActiveTag();
			if (displayCommandHeader({ tag, projectRoot })) console.log();

			const result = await tmCore.tasks.add(
				{
					prompt: options.prompt,
					title: options.title,
					description: options.description,
					details: options.details,
					testStrategy: options.testStrategy,
					dependencies: options.dependencies
						?.split(',')
						.map((id) => id.trim())
						.filter(Boolean),
					discoveredFrom: options.discoveredFrom,
					priority: options.priority,
					research: options.research,
					acceptanceCriteria: options.ac,
					assignee: options.assignee,
					tag
				},
				{
					onWarning: (message) =>
						print(`${chalk.yellow('⚠')} ${terminalSafe(message)}`),
					onDebug: (message) => print(theme.muted(terminalSafe(message))),
					onAiCall: ({ dependencyIds, relatedTaskIds }) => {
						const context = formatResearchContext({
							taskIds: dependencyIds,
							relatedTaskIds,
							files: []
						});
						if (context) console.log(context);
						spinner = createSpinner(
							`Writing the new task${options.research ? ' with research' : ''}…`
						).start();
					}
				}
			);
			spinner?.stop();

			console.log(formatAdded(result));
			const usage = result.telemetryData
				? formatUsageLine(result.telemetryData)
				: '';
			if (usage) console.log(`\n${theme.muted(usage)}`);
		} catch (error: any) {
			if (spinner?.isSpinning) spinner.fail();
			displayError(error, { hint: error?.hint ?? aiErrorHint(error) });
		}
	}

	static register(program: Command, name?: string): AddTaskCommand {
		const command = new AddTaskCommand(name);
		program.addCommand(command);
		return command;
	}
}
