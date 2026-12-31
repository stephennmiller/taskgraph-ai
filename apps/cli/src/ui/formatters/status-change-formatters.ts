/**
 * @fileoverview The confirmation after `set-status`, e.g.
 *
 *   ✓ Task 1  ○ pending → ▶ in-progress
 *
 * set-status runs many times a day, so the change gets one line rather than
 * a box. Several tasks get a count and one aligned line each. Marking a task
 * done adds what it made ready and the next step:
 *
 *   ✓ Task 2  ○ pending → ✓ done
 *     Ready now  3  Write the login page
 *                5  Add logout endpoint
 *   Next: taskgraph next
 *
 * A task someone else is working on stays theirs:
 *
 *   ✓ Task 1  ▶ in-progress (unchanged)
 *   Another session is working on task 1 (claimed 5 minutes ago)
 *   Pick another with taskgraph next --claim, or take it over with
 *   taskgraph set-status 1 in-progress --force
 */

import {
	type ClaimHolder,
	formatRelativeTime,
	type ReadyTask,
	sanitizeForTerminal,
	TAG_NAME_PATTERN,
	type TaskStatus,
	type UnfinishedWork
} from '@tm/core';
import chalk from 'chalk';
import { terminalWidth, wrapLine } from '../layout/helpers.js';
import { theme } from '../theme.js';
import { claimHolderName } from './claim-formatters.js';
import { fit, terminalSafe } from './markdown-formatters.js';
import { getStatusWithColor } from './status-formatters.js';

/** One task's status change */
export interface StatusChange {
	taskId: string;
	oldStatus: TaskStatus;
	newStatus: TaskStatus;
	/** Who is working on it, when set-status left it with them */
	heldBy?: ClaimHolder;
}

const transition = (change: StatusChange) =>
	change.oldStatus === change.newStatus
		? `${getStatusWithColor(change.newStatus)} ${theme.muted('(unchanged)')}`
		: `${getStatusWithColor(change.oldStatus)} → ${getStatusWithColor(change.newStatus)}`;

/**
 * Format the result of a status update.
 *
 * @param changes - The tasks that were updated, in order
 */
export function formatStatusChanges(changes: StatusChange[]): string {
	changes = sanitizeForTerminal(changes);
	const check = chalk.green('✓');
	if (changes.length === 1) {
		const [change] = changes;
		return `${check} Task ${theme.brand(change.taskId)}  ${transition(change)}`;
	}

	const idWidth = Math.max(0, ...changes.map((c) => c.taskId.length));
	return [
		`${check} Updated ${changes.length} tasks`,
		...changes.map(
			(change) =>
				`  ${theme.brand(change.taskId.padEnd(idWidth))}  ${transition(change)}`
		)
	].join('\n');
}

/**
 * Who holds each task that set-status in-progress left with them, and how to
 * go on; empty when there are none
 */
export function formatHeldTasks(changes: StatusChange[], tag?: string): string {
	const held = changes.flatMap(({ taskId, heldBy }) =>
		heldBy ? [{ taskId: terminalSafe(taskId), ...heldBy }] : []
	);
	if (held.length === 0) return '';
	const since = (at?: string) =>
		at && !Number.isNaN(Date.parse(at))
			? theme.muted(` (claimed ${formatRelativeTime(at)})`)
			: '';
	const flag = tagFlag(tag);
	return [
		...held.map(
			(h) =>
				chalk.yellow(
					`${claimHolderName(h.claimedBy)} is working on task ${h.taskId}`
				) + since(h.claimedAt)
		),
		`Pick another with ${theme.brand(`taskgraph next --claim${flag}`)}, or take ${held.length === 1 ? 'it' : 'them'} over with`,
		theme.brand(
			`taskgraph set-status ${held.map((h) => h.taskId).join(',')} in-progress --force${flag}`
		)
	].join('\n');
}

/**
 * One line per task marked done over open work, so a slip shows:
 *
 *   Task 4 is done, but its dependencies 2, 3 are still open
 */
export function formatUnfinished(
	unfinished: UnfinishedWork[],
	width = terminalWidth()
): string {
	return unfinished
		.flatMap(({ taskId, dependencies, subtasks }) => {
			const names = (ids: string[], one: string, many: string) =>
				ids.length === 0
					? []
					: [`${ids.length === 1 ? one : many} ${ids.join(', ')}`];
			const open = [
				...names(dependencies, 'dependency', 'dependencies'),
				...names(subtasks, 'subtask', 'subtasks')
			];
			const count = dependencies.length + subtasks.length;
			const line = `Task ${taskId} is done, but its ${open.join(' and ')} ${count === 1 ? 'is' : 'are'} still open`;
			return wrapLine(terminalSafe(line), width, '  ');
		})
		.map((line) => chalk.yellow(line))
		.join('\n');
}

/** ` --tag <name>` for a command that must act on the tag this one did */
const tagFlag = (tag?: string) =>
	tag === undefined
		? ''
		: ` --tag ${TAG_NAME_PATTERN.test(tag) ? tag : '<tag>'}`;

/**
 * The lines after a task reached done: the tasks and subtasks it made ready,
 * IDs aligned and titles cut to the width, then the next step. A `--tag`
 * write gets `next --tag` so the step reads the same tag.
 */
export function formatReadyAfterDone(
	ready: ReadyTask[],
	width = terminalWidth(),
	tag?: string
): string {
	const label = 'Ready now';
	const idWidth = Math.max(0, ...ready.map((t) => terminalSafe(t.id).length));
	const room = width - (2 + label.length + 2 + idWidth + 2);
	const rows = ready.map(
		(task, i) =>
			`  ${theme.muted(i === 0 ? label : ' '.repeat(label.length))}  ` +
			`${theme.brand(terminalSafe(task.id).padEnd(idWidth))}  ` +
			fit(terminalSafe(task.title), Math.max(10, room))
	);
	return [
		...rows,
		theme.muted('Next: ') + theme.brand(`taskgraph next${tagFlag(tag)}`)
	].join('\n');
}

/**
 * The line when a change waits in the outbox (`github.progress:
 * "github"`), after one saying why when a GitHub call failed
 */
export function formatGitHubQueued(reason?: string): string {
	const line =
		theme.muted('Saved locally; the next ') +
		theme.brand('taskgraph issues push') +
		theme.muted(' sends it to GitHub');
	if (reason === undefined) return line;
	return `${theme.muted(`GitHub not updated: ${terminalSafe(reason)}`)}\n${line}`;
}
