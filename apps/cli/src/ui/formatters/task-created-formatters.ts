/**
 * @fileoverview What `add-task` prints once the task is saved, e.g.
 *
 *   ✓ Added task 4  Export bookmarks as a Netscape HTML file · medium priority
 *     Depends on  1  Set up the database schema
 *                 2  Email and password sign-in with sessions  added by AI
 *                 3  Bookmark CRUD endpoints                   added by AI
 *   Next: taskgraph show 4 to read it, or taskgraph expand 4 to break it down
 *
 * With `--discovered-from=2` it adds a row that doesn't block the task:
 *
 *     Discovered from  2  Email and password sign-in with sessions
 *
 * and after `add-task --batch`:
 *
 *   ✓ Added 2 tasks
 *     4  Add the login endpoint
 *     5  Build the login page    waits on 4
 *   Next: taskgraph next to start one
 *
 * It replaces a boxed "Task 4 Created Successfully" with the title, status
 * and priority repeated as labelled lines, a dependency list with titles cut
 * to 30 characters, a "Dependency Analysis" that counted the same
 * dependencies again, and a numbered "Next Steps" list of three commands.
 */

import { sanitizeForTerminal } from '@tm/core';
import chalk from 'chalk';
import { terminalWidth, wrapLine } from '../layout/helpers.js';
import { theme } from '../theme.js';
import { fit } from './markdown-formatters.js';

export interface CreatedTaskDependency {
	id: number | string;
	/** Title of the task depended on; empty when it can't be found */
	title: string;
	/** The AI added it; you didn't pass it with --dependencies */
	addedByAi?: boolean;
}

export interface CreatedTask {
	id: number | string;
	title: string;
	priority?: string;
	/** What the new task depends on */
	dependencies: CreatedTaskDependency[];
	/** The task it was found while doing (`--discovered-from`); never blocks */
	discoveredFrom?: CreatedTaskDependency;
}

/**
 * Format the confirmation after `add-task`.
 *
 * @param created - The saved task and its dependencies
 * @param width - Terminal width; titles are cut to fit
 */
export function formatTaskCreated(
	created: CreatedTask,
	width = terminalWidth()
): string {
	// Titles come from tasks.json: no escape sequences to the terminal
	const task = sanitizeForTerminal(created);
	const lines: string[] = [];
	const priority = task.priority
		? theme.muted(` · ${task.priority} priority`)
		: '';
	const priorityLength = priority ? ` · ${task.priority} priority`.length : 0;
	const lead = `✓ Added task ${task.id}  `;
	const title = fit(
		task.title,
		Math.max(10, width - lead.length - priorityLength)
	);
	lines.push(
		`${chalk.green('✓')} Added task ${theme.brand(String(task.id))}  ${title}${priority}`
	);

	const groups: Array<[string, CreatedTaskDependency[]]> = [
		['Depends on', task.dependencies],
		['Discovered from', task.discoveredFrom ? [task.discoveredFrom] : []]
	];
	const all = groups.flatMap(([, deps]) => deps);
	if (all.length > 0) {
		const labelWidth = Math.max(
			...groups.filter(([, deps]) => deps.length).map(([l]) => l.length)
		);
		const idWidth = Math.max(...all.map((dep) => String(dep.id).length));
		const note = 'added by AI';
		const hasNote = all.some((dep) => dep.addedByAi);
		const fixed = 2 + labelWidth + 2 + idWidth + 2;
		const titleRoom = Math.max(
			10,
			width - fixed - (hasNote ? note.length + 2 : 0)
		);
		const titleWidth = Math.min(
			titleRoom,
			Math.max(...all.map((dep) => (dep.title || 'unknown task').length))
		);

		for (const [label, deps] of groups) {
			deps.forEach((dep, index) => {
				const name = fit(dep.title || 'unknown task', titleWidth);
				const row =
					`  ${(index === 0 ? label : '').padEnd(labelWidth)}  ` +
					`${theme.brand(String(dep.id).padEnd(idWidth))}  ` +
					(dep.addedByAi
						? `${name.padEnd(titleWidth)}  ${theme.muted(note)}`
						: name);
				lines.push(row);
			});
		}
	}

	const next =
		`Next: ${theme.brand(`taskgraph show ${task.id}`)} to read it, or ` +
		`${theme.brand(`taskgraph expand ${task.id}`)} to break it down`;
	lines.push(...wrapLine(next, width, '      '));

	return lines.join('\n');
}

/**
 * Format the confirmation after `add-task --batch`: one row per task
 *
 * @param tasks - The saved tasks, in the order given
 * @param width - Terminal width; titles are cut to fit
 */
export function formatTasksCreated(
	tasks: Array<{
		id: number | string;
		title: string;
		dependencies?: Array<number | string>;
	}>,
	width = terminalWidth()
): string {
	const rows = sanitizeForTerminal(tasks).map((task) => ({
		id: String(task.id),
		title: task.title,
		waits: task.dependencies?.length
			? `waits on ${task.dependencies.join(', ')}`
			: ''
	}));
	const idWidth = Math.max(...rows.map((row) => row.id.length));
	const waitsWidth = Math.max(...rows.map((row) => row.waits.length));
	const titleWidth = Math.min(
		Math.max(...rows.map((row) => row.title.length)),
		Math.max(10, width - idWidth - 4 - (waitsWidth ? waitsWidth + 2 : 0))
	);
	return [
		`${chalk.green('✓')} Added ${rows.length} task${rows.length === 1 ? '' : 's'}`,
		...rows.map(({ id, title, waits }) => {
			const name = fit(title, titleWidth);
			return (
				`  ${theme.brand(id.padEnd(idWidth))}  ` +
				(waits ? `${name.padEnd(titleWidth)}  ${theme.muted(waits)}` : name)
			);
		}),
		`Next: ${theme.brand('taskgraph next')} to start one`
	].join('\n');
}
