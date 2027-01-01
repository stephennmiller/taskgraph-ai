/**
 * @fileoverview Stops `set-status '#12' done` when #12 is the issue of a
 * task with another ID, so it can't change the wrong task
 */

import { createTmCore, issueLikeWords } from '@tm/core';
import type { Command } from 'commander';
import { terminalSafe } from '../ui/formatters/markdown-formatters.js';
import { displayError, printError } from './error-handler.js';
import { getProjectRoot } from './project-root.js';

/** Commands whose arguments after the ID, if it takes one, are text */
const TEXT_AFTER: Record<string, number> = {
	'add-task': 0,
	research: 0,
	note: 1,
	update: 1,
	'update-task': 1,
	'update-subtask': 1
};

/**
 * Exit 1 when an ID the command was given is another task's issue. Not
 * async itself: a promise from a hook makes every command start a tick later
 * @param _hookedCommand - The program
 * @param command - The command about to run
 */
export function refuseIssueMixup(
	_hookedCommand: Command,
	command: Command
): Promise<void> | undefined {
	const options = command.opts();
	const words = issueLikeWords([
		...command.args.slice(0, TEXT_AFTER[command.name()]),
		...Object.values(options).filter((value) => typeof value === 'string')
	]);
	// Almost always: a plain number needs no look at the tasks
	return words.length > 0 ? check(words, options.project) : undefined;
}

async function check(words: string[], project?: string): Promise<void> {
	try {
		const tmCore = await createTmCore({
			projectPath: getProjectRoot(project)
		});
		const mixup = await tmCore.github.issueMixup(words);
		if (!mixup) return;
		const { typed, readAs, task } = mixup;
		const id = terminalSafe(task.id);
		printError(
			`${typed} is the issue of task ${id}  ${terminalSafe(task.title)}`,
			`Use \`${id}\` for that task, or \`${readAs}\` for task ${readAs}`
		);
	} catch (error) {
		displayError(error);
	}
	process.exit(1);
}
