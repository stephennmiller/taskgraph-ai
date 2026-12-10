/**
 * @fileoverview `taskgraph format [--check]`: save every tag of tasks.json
 * unchanged, in the layout the current version writes, so a layout change
 * can be committed on its own (#1225). Thin layer over formatTasksFile.
 *
 *   ✓ Rewrote .taskgraph/tasks/tasks.json in the current layout
 *
 * `--check` writes nothing and exits 1 when the file would change.
 */

import path from 'node:path';
import { formatTasksFile } from '@tm/core';
import chalk from 'chalk';
import { Command } from 'commander';
import { terminalSafe } from '../ui/formatters/markdown-formatters.js';
import { displayError, printError } from '../utils/error-handler.js';
import { getProjectRoot } from '../utils/project-root.js';
import { projectOption } from '../utils/shared-options.js';

export class FormatCommand extends Command {
	constructor(name?: string) {
		super(name || 'format');

		this.description('Rewrite tasks.json in the current layout')
			.option('--check', 'Change nothing; exit 1 if the file would change')
			.addOption(projectOption())
			.action(async (options: { check?: boolean; project?: string }) => {
				await this.executeCommand(options);
			});
	}

	private async executeCommand(options: {
		check?: boolean;
		project?: string;
	}): Promise<void> {
		try {
			const root = getProjectRoot(options.project);
			const { path: file, changed } = await formatTasksFile(
				root,
				options.check
			);
			const shown = terminalSafe(path.relative(root, file));
			if (!changed) {
				console.log(`${shown} is already in the current layout`);
			} else if (options.check) {
				printError(
					`${shown} isn't in the current layout`,
					'Run `taskgraph format` to rewrite it without changing a task'
				);
				process.exitCode = 1;
			} else {
				console.log(
					`${chalk.green('✓')} Rewrote ${shown} in the current layout`
				);
			}
		} catch (error: unknown) {
			displayError(error, { skipExit: true });
			process.exitCode = 1;
		}
	}
}
