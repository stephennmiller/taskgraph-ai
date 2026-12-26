/**
 * @fileoverview The task list `sync-readme` writes into README.md: how many
 * tasks are done and one row per task, between export markers, so a later
 * sync replaces the section and leaves the rest of the README alone.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';
import type { Task } from '../../../common/types/index.js';
import { resolvePathInsideRoot } from '../../../common/utils/path-inside-root.js';
import { writeProjectFile } from '../../storage/adapters/file-storage/file-operations.js';

export interface ReadmeExportOptions {
	/** Include each task's subtasks as rows */
	withSubtasks?: boolean;
	/** Only tasks with this status, or a comma-separated list; 'all' for every task */
	status?: string;
}

const START = '<!-- TASKGRAPH_EXPORT_START -->';
const END = '<!-- TASKGRAPH_EXPORT_END -->';

const STATUS_LABELS: Record<string, string> = {
	done: '✓&nbsp;done',
	'in-progress': '►&nbsp;in-progress',
	pending: '○&nbsp;pending',
	blocked: '!&nbsp;blocked',
	deferred: 'x&nbsp;deferred',
	cancelled: 'x&nbsp;cancelled',
	review: '?&nbsp;review'
};

const statusLabel = (status: string | undefined) =>
	(status && STATUS_LABELS[status]) || status || 'pending';

// A title is one table cell: no row breaks, no column breaks, no export markers
const cell = (text: string) =>
	text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').replace(/<!--/g, '&lt;!--');

const dependencyList = (deps: unknown[] | undefined) => deps?.join(', ') ?? '';

/** tm-core gives the report's score as `complexity`; older files stored complexityScore */
const scoreOf = (task: object): number | undefined => {
	const { complexity, complexityScore } = task as {
		complexity?: number;
		complexityScore?: number;
	};
	return complexity ?? complexityScore;
};

/**
 * The markdown for README.md: the done count over every task in the tag, then
 * a row for each task the status filter keeps. Complexity is a column only when
 * a listed task has a score.
 */
export function renderReadmeTasks(
	tasks: Task[],
	{ withSubtasks = false, status }: ReadmeExportOptions = {}
): string {
	const allowed =
		status && status.toLowerCase() !== 'all'
			? status
					.split(',')
					.map((s) => s.trim().toLowerCase())
					.filter((s) => s.length > 0)
			: null;
	const shown = allowed
		? tasks.filter(
				(task) => task.status && allowed.includes(task.status.toLowerCase())
			)
		: tasks;

	const done = tasks.filter((task) => task.status === 'done').length;
	const showing = allowed ? ` · showing ${cell(allowed.join(', '))}` : '';
	const rows = shown.flatMap((task) => [
		{
			id: String(task.id),
			title: task.title,
			status: task.status,
			priority: task.priority || 'medium',
			dependencies: task.dependencies,
			score: scoreOf(task)
		},
		...(withSubtasks ? (task.subtasks ?? []) : []).map((subtask) => ({
			id: `${task.id}.${subtask.id}`,
			title: subtask.title,
			status: subtask.status,
			priority: '',
			dependencies: subtask.dependencies,
			score: scoreOf(subtask)
		}))
	]);
	const showComplexity = rows.some((row) => row.score);

	const tableRow = (cells: string[], complexity: string) =>
		`| ${(showComplexity ? [...cells, complexity] : cells).join(' | ')} |`;
	return `${[
		`${done} of ${tasks.length} tasks done${showing}`,
		'',
		tableRow(
			['ID', 'Title', 'Status', 'Priority', 'Dependencies'],
			'Complexity'
		),
		tableRow([':-', ':-', ':-', ':-', ':-'], ':-'),
		...rows.map((row) =>
			tableRow(
				[
					row.id,
					cell(row.title),
					statusLabel(row.status),
					row.priority,
					dependencyList(row.dependencies)
				],
				row.score ? String(row.score) : ''
			)
		)
	].join('\n')}\n`;
}

/**
 * README.md with the export section replaced, or appended when it has none
 * @param readme - The current README, or null when there is none
 */
export function mergeReadmeSection(
	readme: string | null,
	section: string,
	projectName: string
): string {
	const current =
		readme ??
		`# ${projectName}\n\nThis project is managed using TaskGraph.\n\n`;
	const start = current.indexOf(START);
	const end = start === -1 ? -1 : current.indexOf(END, start);
	// Appending here would let the next sync delete the text after the orphan
	if (start !== -1 && end === -1) {
		throw errorWithHint(
			ERROR_CODES.INVALID_INPUT,
			`README.md has ${START} with no ${END} after it`,
			`Add ${END} where the old export ends, or delete ${START}, then run sync-readme again`
		);
	}
	if (start !== -1) {
		return (
			current.substring(0, start) +
			section +
			current.substring(end + END.length)
		);
	}
	return `${current}\n${section}`;
}

/**
 * Write the export section into the project's README.md, creating the file
 * when there is none
 * @returns The README's path
 */
export function writeReadmeExport(
	projectRoot: string,
	tasks: Task[],
	options: ReadmeExportOptions & { projectName: string }
): string {
	const readmePath = path.join(projectRoot, 'README.md');
	// A symlinked README keeps its link, but only to a file inside the project
	const realRoot = fs.realpathSync(projectRoot);
	const target = resolvePathInsideRoot(realRoot, readmePath);
	if (target === null) {
		throw errorWithHint(
			ERROR_CODES.INVALID_INPUT,
			`README.md links to a file outside ${projectRoot}`,
			'Point README.md at a file inside the project, or replace the link with a regular file'
		);
	}
	let readme: string | null = null;
	try {
		readme = fs.readFileSync(target, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	const section = `${START}\n${renderReadmeTasks(tasks, options)}\n${END}\n`;
	writeProjectFile(
		realRoot,
		target,
		mergeReadmeSection(readme, section, options.projectName),
		{ atomic: true }
	);
	return readmePath;
}
