/**
 * @fileoverview `remove-task` (with `--convert` for subtasks) and
 * `clear-subtasks`: thin layers over tm-core's tasks.previewTaskRemoval,
 * removeTasks, removeSubtasks and clearSubtasks. `remove-subtask` stays as a
 * hidden alias for scripts (#882).
 */

import { splitIds, type TmCore } from '@tm/core';
import { Command, Option } from 'commander';
import {
	formatClearedSubtasks,
	formatClearPlan,
	formatClearQuestion
} from '../ui/formatters/clear-subtasks-formatters.js';
import { terminalSafe } from '../ui/formatters/markdown-formatters.js';
import {
	formatRemovalPlan,
	formatRemovalQuestion,
	formatTasksRemoved
} from '../ui/formatters/remove-task-formatters.js';
import { formatSubtaskRemoved } from '../ui/formatters/subtask-change-formatters.js';
import { noticeOldAlias } from '../utils/alias-notice.js';
import { confirm } from '../utils/confirm.js';
import {
	describeError,
	displayError,
	printError
} from '../utils/error-handler.js';
import { projectOption, tagOption } from '../utils/shared-options.js';
import {
	legacyFileOption,
	otherTasksFileError
} from '../utils/tasks-file-option.js';
import { withTmCore } from '../utils/with-tm-core.js';

interface RemovalOptions {
	id?: string;
	all?: boolean;
	convert?: boolean;
	yes?: boolean;
	tag?: string;
	project?: string;
	file?: string;
}

/** The options every removal command takes */
function removalCommand(name: string, description: string): Command {
	return new Command(name)
		.description(description)
		.addOption(tagOption())
		.addOption(projectOption())
		.addOption(legacyFileOption())
		.hook('preAction', (cmd) => {
			const { file, project } = cmd.opts<RemovalOptions>();
			const fileError = otherTasksFileError(
				file,
				'remove-task and clear-subtasks',
				project
			);
			if (fileError) displayError(fileError);
		});
}

/**
 * Show what goes, then ask. Without a terminal, where a prompt would hang
 * scripts and agents, print that it needs --yes and set exit code 1.
 */
async function confirmRemoval(ask: {
	needs: string;
	yes: string;
	plan: () => string;
	question: string;
	cancelled: string;
}): Promise<boolean> {
	if (!(process.stdin.isTTY && process.stdout.isTTY)) {
		printError(ask.needs, ask.yes);
		process.exitCode = 1;
		return false;
	}
	console.log(ask.plan());
	return confirm(ask.question, ask.cancelled);
}

async function removeTasks(
	tmCore: TmCore,
	options: RemovalOptions
): Promise<void> {
	const preview = await tmCore.tasks.previewTaskRemoval(options.id ?? '', {
		tag: options.tag
	});
	const { found, missing } = preview;
	// One unknown ID refuses the whole list, as MCP and tm-core do: it was
	// probably mistyped, and the rest may have been chosen with it in mind
	if (missing.length > 0) {
		printError(
			`${missing.length === 1 ? 'Task' : 'Tasks'} ${missing.map(terminalSafe).join(', ')} not found; nothing was removed`,
			'Run `taskgraph list` to see task IDs, then retry without the unknown ones'
		);
		process.exitCode = 1;
		return;
	}

	if (
		!options.yes &&
		!(await confirmRemoval({
			needs: 'Removing tasks needs confirmation',
			yes: 'Pass `--yes` to remove them without asking',
			plan: () => formatRemovalPlan(preview),
			question: formatRemovalQuestion(preview),
			cancelled: 'Cancelled; nothing was removed'
		}))
	) {
		return;
	}

	const ids = found.map(({ id }) => id);
	const result = await tmCore.tasks.removeTasks(ids.join(','), {
		tag: options.tag
	});
	if (result.errors.length > 0) {
		// The tasks are gone even so; say so, or a retry reports them not found
		printError(
			`Removed ${result.removedTasks.length} of ${ids.length}: ${result.errors.map(terminalSafe).join('\n')}`,
			'Run `taskgraph list` to see what is left'
		);
		process.exitCode = 1;
		return;
	}
	console.log(
		formatTasksRemoved(
			ids,
			result.danglingDependents,
			options.tag,
			result.droppedDependents
		)
	);
}

/** Remove subtasks, or with --convert make them tasks; no prompt, as before */
function removeSubtasks(name: string, options: RemovalOptions) {
	const ids = splitIds(options.id ?? '');
	// A task ID gets a pointer to remove-task; tm-core checks the rest
	const taskId = ids.find((id) => !id.includes('.'));
	if (taskId) {
		printError(
			`"${terminalSafe(taskId)}" isn't a subtask ID`,
			options.convert
				? 'Only subtasks (like 5.2) can be converted to tasks'
				: `Subtask IDs look like 5.2; for a task, run \`taskgraph remove-task ${terminalSafe(taskId)}\``
		);
		process.exit(1);
	}
	if (ids.length === 0) {
		printError(
			`${name} needs the subtask to remove`,
			`Try \`taskgraph ${name} 5.2\``
		);
		process.exit(1);
	}
	return withTmCore(options, async (tmCore) => {
		// One call checks every ID, then removes them all in one save
		const { converted } = await tmCore.tasks.removeSubtasks(ids, {
			tag: options.tag,
			convert: options.convert
		});
		ids.forEach((id, i) => {
			console.log(formatSubtaskRemoved(id, converted[i]));
		});
	});
}

/** `remove-task 5` and `remove-task --id=5` mean the same */
function idArgument(command: Command, description: string): Command {
	return command.argument('[ids]', description).hook('preAction', (cmd) => {
		const [ids] = cmd.args;
		if (ids === undefined) return;
		const flag = cmd.opts<RemovalOptions>().id;
		// Two different lists would silently drop the one given as the argument
		if (flag !== undefined && flag !== ids) {
			printError(
				'Give the IDs as an argument or as --id, not both',
				`Try \`taskgraph ${cmd.name()} ${terminalSafe(ids)}\``
			);
			process.exit(1);
		}
		cmd.setOptionValue('id', ids);
	});
}

export class RemoveTaskCommand {
	static register(program: Command): void {
		const command = idArgument(
			removalCommand('remove-task', 'Remove a task or subtask'),
			'Task or subtask to remove (5 or 5.2); several with commas (5,6.1,7)'
		)
			.option('-i, --id <ids>', 'The same as the [ids] argument')
			.option(
				'--convert',
				'Make the subtasks standalone tasks instead of deleting them'
			)
			.option('-y, --yes', 'Remove without asking', false)
			.hook('preAction', (cmd) => {
				if (splitIds(cmd.opts<RemovalOptions>().id ?? '').length === 0) {
					printError(
						'remove-task needs the task to remove',
						'Try `taskgraph remove-task 5`'
					);
					process.exit(1);
				}
			})
			.action((_ids, options: RemovalOptions) =>
				options.convert
					? removeSubtasks('remove-task', options)
					: withTmCore(options, (tmCore) => removeTasks(tmCore, options))
			);
		program.addCommand(command);
	}
}

/** Hidden alias of `remove-task <subtask>` and `remove-task --convert` */
export class RemoveSubtaskCommand {
	static register(program: Command): void {
		const command = removalCommand(
			'remove-subtask',
			'Alias of remove-task <subtask>'
		);
		noticeOldAlias(command, 'remove-task');
		idArgument(command, 'Subtask to remove (5.2); several with commas')
			.option('-i, --id <id>', 'The same as the [ids] argument')
			.option(
				'--convert',
				'Make the subtask a standalone task instead of deleting it'
			)
			// Task files are written by `generate`; the old flag already did nothing
			.addOption(new Option('--generate').hideHelp())
			.action((_ids, options: RemovalOptions) =>
				removeSubtasks('remove-subtask', options)
			);
		program.addCommand(command, { hidden: true });
	}
}

export class ClearSubtasksCommand {
	static register(program: Command): void {
		const command = idArgument(
			removalCommand('clear-subtasks', 'Remove all subtasks from tasks'),
			'Task to clear; several with commas (3,5)'
		)
			.option('-i, --id <ids>', 'The same as the [ids] argument')
			.option('--all', 'Clear every task')
			.option('-y, --yes', 'Clear without asking', false)
			.action((ids: string | undefined, options: RemovalOptions) => {
				// Read as "all of task 3's", `3 --all` would clear every task
				if (ids !== undefined && options.all) {
					printError(
						'Give the tasks to clear or --all, not both',
						`Try \`taskgraph clear-subtasks ${terminalSafe(ids)}\``
					);
					process.exit(1);
				}
				if (!options.id && !options.all) {
					printError(
						'Choose which tasks to clear',
						'Try `taskgraph clear-subtasks 3,5`, or `--all`'
					);
					process.exit(1);
				}
				return withTmCore(options, async (tmCore) => {
					const ids = options.all ? 'all' : (options.id as string);
					const tag = { tag: options.tag };
					try {
						if (!options.yes) {
							const preview = await tmCore.tasks.previewClearSubtasks(ids, tag);
							// With no subtasks to lose there is nothing to ask
							if (
								preview.cleared.length > 0 &&
								!(await confirmRemoval({
									needs: 'Clearing subtasks needs confirmation',
									yes: 'Pass `--yes` to clear them without asking',
									plan: () => formatClearPlan(preview),
									question: formatClearQuestion(preview),
									cancelled: 'Cancelled; nothing was cleared'
								}))
							) {
								return;
							}
						}
						const result = await tmCore.tasks.clearSubtasks(ids, tag);
						console.log(formatClearedSubtasks(result));
					} catch (error: unknown) {
						const { message, hint } = describeError(error);
						printError(`${message}; nothing was cleared`, hint);
						process.exitCode = 1;
					}
				});
			});
		program.addCommand(command);
	}
}
