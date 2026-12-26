/**
 * @fileoverview What `taskgraph show <id>` prints, e.g.
 *
 *   Task 2  Email and password sign-in with sessions
 *   ▶ in-progress · high priority · complexity 7 (high) · depends on 1
 *   related to 4 · discovered from 3
 *   3 loop iterations · $1.24 · 12m 5s
 *   From docs/prd.md#authentication
 *
 *   Let people create an account with an email and password, sign in, and
 *   stay signed in across browser restarts.
 *
 *   Details
 *     Hash passwords with bcrypt (cost 12). Store sessions in the sessions
 *     table with a 30-day sliding expiry.
 *
 *   Test strategy
 *     Integration test that signs up, signs in and restarts the server.
 *
 *   Notes
 *     Nov 12 19:47  Chose argon2 over bcrypt: the login API already depends
 *                   on it
 *     Nov 13 09:02  Sessions table migrated
 *
 *   Subtasks · 1 of 3 done
 *     2.1  ✓ done         Password hashing helpers
 *     2.2  ▶ in-progress  Sessions table and cookie middleware  after 2.1
 *     2.3  ○ pending      Sign-in rate limiting                 after 2.2
 *
 *   Next: taskgraph update 2 --prompt='...' to update details
 *
 * Notes are the timestamped blocks `note`, `update --append` and
 * `update-subtask` add to the details, which used to print as raw
 * `<info added on …>` tags under Details.
 *
 * It replaces a boxed title, a bordered two-column table whose labels
 * slipped out of line with their values when a value wrapped, a box for each
 * of up to ten sections, a boxed "Subtasks" heading over a bordered table,
 * and a boxed, numbered list of suggested actions.
 */

import {
	buildChecklist,
	formatTaskData,
	fullSubtaskId,
	getPrdSource,
	getTaskLinks,
	resolveSubtaskDependency,
	type Subtask,
	sanitizeForTerminal,
	splitNotes,
	type Task,
	type TaskChecklist,
	type TaskStatus
} from '@tm/core';
import chalk from 'chalk';
import { terminalWidth, wrapLine } from '../layout/helpers.js';
import {
	getSuggestedActions,
	type SuggestedAction
} from '../suggested-actions.js';
import { theme } from '../theme.js';
import { formatChecklist } from './checklist-formatters.js';
import { complexityLevel } from './complexity-formatters.js';
import {
	fit,
	formatMarkdown,
	formatRawText,
	isHtml,
	joinFacts,
	terminalSafe,
	toMarkdown
} from './markdown-formatters.js';
import { getPriorityWithColor } from './priority-formatters.js';
import { getStatusWithColor } from './status-formatters.js';
import { formatLoopSpend } from './usage-formatters.js';

/** Text wraps at the terminal width, but no wider than this */
const MAX_WIDTH = 100;
/** Section bodies sit under their heading */
const INDENT = '  ';

export interface TaskDetailOptions {
	/**
	 * The ID as the user asked for it. A subtask object only knows its own
	 * number, so pass `2.3` when showing subtask 3 of task 2.
	 */
	id?: string;
	/**
	 * The task's acceptance criteria and the project's Definition of Done
	 * (`tasks.getChecklist`). Without it, only the task's own criteria show.
	 */
	checklist?: TaskChecklist;
	/**
	 * The PRD section the task cites (`tasks.getPrdSection`), printed as
	 * written so routes and field names reach the reader exactly
	 */
	prdSection?: { source: string; text: string };
	/**
	 * The task's subtasks were filtered by status (`show --status`, done in
	 * `tasks.get`): the statuses kept and how many subtasks there are in all
	 */
	subtaskFilter?: { statuses: string[]; total: number };
	/** Unfinished dependencies stand in the way, so don't suggest starting it */
	blocked?: boolean;
	/** Terminal width */
	width?: number;
	/**
	 * Print the description, details, test strategy and approach as written
	 * (prose wrapped, not rendered as markdown). Set when stdout isn't a terminal:
	 * the reader is an agent or a script, and rendering loads marked,
	 * marked-terminal and turndown (#836).
	 */
	rawText?: boolean;
	/** Fence the task text in `<task-data>` for an agent; default true (#876) */
	fence?: boolean;
	/** Commits that name this task (`tasks.getCommits`), newest first */
	commits?: Array<{ sha: string; subject: string }>;
	/** End with the `Next:` line; default true. `show 1,2` leaves it out */
	nextStep?: boolean;
}

/** `1`, `1 and 3`, `1, 3 and 4` */
const listIds = (ids: string[]) =>
	ids.length <= 1
		? ids.join('')
		: `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}`;

const isSubtask = (task: Task | Subtask): task is Subtask =>
	'parentId' in task && task.parentId !== undefined;

/** Full IDs of what a task or subtask depends on (`2.1` for a sibling) */
function dependencyIds(task: Task | Subtask): string[] {
	const deps = task.dependencies ?? [];
	return isSubtask(task)
		? deps.map((dep) => resolveSubtaskDependency(task.parentId, dep))
		: deps.map(String);
}

/** Lines of `text`, each prefixed with `indent` and fitting `width` */
function wrapIndented(text: string, width: number, indent = INDENT): string[] {
	return wrapLine(text, width - indent.length, '').map((line) => indent + line);
}

/** Render stored markdown or HTML, indented under a heading */
function body(
	content: string,
	width: number,
	rawText: boolean | undefined,
	indent = INDENT
): string[] {
	const columns = Math.max(20, width - indent.length);
	const text = rawText
		? formatRawText(content, columns)
		: formatMarkdown(toMarkdown(content), columns, {
				breaks: true,
				// The backslashes turndown adds to converted HTML are markdown's
				keepBackslashes: !isHtml(content)
			});
	return text.split('\n').map((line) => (line.trim() ? indent + line : ''));
}

/**
 * `Nov 12 19:47  fixed the thing`: when each note was added (local time, with
 * the year when it isn't this one) and its text, hanging under itself
 */
function noteRows(
	notes: ReturnType<typeof splitNotes>['notes'],
	width: number,
	rawText: boolean | undefined
): string[] {
	const thisYear = new Date().getFullYear();
	const stamps = notes.map(({ addedAt }) => {
		const date = addedAt.toLocaleDateString('en-US', {
			month: 'short',
			day: 'numeric',
			year: addedAt.getFullYear() === thisYear ? undefined : 'numeric'
		});
		return `${date.replace(',', '')} ${addedAt.toTimeString().slice(0, 5)}`;
	});
	const stampWidth = Math.max(...stamps.map((stamp) => stamp.length));
	const hang = ' '.repeat(INDENT.length + stampWidth + 2);
	return notes.flatMap((note, i) => {
		const [first = '', ...rest] = body(note.text, width, rawText, hang);
		const stamp = theme.muted(stamps[i].padEnd(stampWidth));
		return [`${INDENT}${stamp}  ${first.slice(hang.length)}`, ...rest];
	});
}

/**
 * `Task 2  Email and password…`, with a long title wrapped under itself
 */
function header(label: string, title: string, width: number): string[] {
	const lead = `${label}  `;
	const [first, ...rest] = wrapLine(title, width - lead.length, '');
	const pad = ' '.repeat(lead.length);
	return [
		theme.brand.bold(label) + '  ' + chalk.bold(first),
		...rest.map((line) => pad + chalk.bold(line))
	];
}

/** Link IDs named per type in `show` before `and N more` */
const MAX_LINK_IDS = 6;

/**
 * Links that don't block, apart from what the task depends on:
 * `related to 4 and 6`, `discovered from 3`
 */
function linkFacts(task: Task | Subtask): string[] {
	const links = getTaskLinks(task, isSubtask(task) ? task.parentId : undefined);
	const ids = (type: string) =>
		links.filter((link) => link.type === type).map((link) => link.id);
	// Links aren't limited the way blockers are; keep each fact to one line
	const someIds = (all: string[]) =>
		all.length <= MAX_LINK_IDS
			? listIds(all)
			: `${all.slice(0, MAX_LINK_IDS).join(', ')} and ${all.length - MAX_LINK_IDS} more`;
	const facts: string[] = [];
	const related = ids('related');
	if (related.length > 0) facts.push(`related to ${someIds(related)}`);
	const found = ids('discovered-from');
	if (found.length > 0) facts.push(`discovered from ${someIds(found)}`);
	return facts.map((fact) => theme.muted(fact));
}

/** `▶ in-progress · high priority · assigned to octocat · complexity 7 · depends on 1` */
function facts(task: Task | Subtask, width: number): string[] {
	const parts = [getStatusWithColor(task.status as TaskStatus)];
	if (task.priority) {
		parts.push(`${getPriorityWithColor(task.priority)} priority`);
	}
	if (task.assignee) parts.push(theme.muted(`assigned to ${task.assignee}`));
	if (typeof task.complexity === 'number') {
		const level = complexityLevel(task.complexity).toLowerCase();
		parts.push(theme.muted(`complexity ${task.complexity} (${level})`));
	}
	const deps = dependencyIds(task);
	if (deps.length > 0) {
		parts.push(theme.muted(`depends on ${listIds(deps)}`));
	}
	parts.push(...linkFacts(task));
	if (task.category) parts.push(theme.muted(task.category));
	if (task.skills && task.skills.length > 0) {
		parts.push(theme.accent(task.skills.join(', ')));
	}
	return joinFacts(parts, width);
}

/** `3 loop iterations · $1.24 · 12m 5s`: what loop runs spent on it, if any */
function spendLine(task: Task | Subtask): string[] {
	const { usd, durationMs, iterations } = task.spend ?? {};
	// A hand edit can leave anything here
	if (![usd, durationMs, iterations].every(Number.isFinite)) return [];
	const runs = `${iterations} loop ${iterations === 1 ? 'iteration' : 'iterations'}`;
	return [theme.muted(runs) + formatLoopSpend({ costUsd: usd, durationMs })];
}

/** `From docs/prd.md#authentication`: the PRD section parse-prd made it from */
function sourceLine(task: Task | Subtask, width: number): string[] {
	const source = getPrdSource(task);
	if (!source) return [];
	return [theme.muted('From ') + theme.text(fit(source, width - 5))];
}

const heading = (text: string, note?: string) =>
	theme.heading(text) + (note ? theme.muted(` · ${note}`) : '');

/** `create  src/routes/bookmarks.ts  New router for the endpoints` */
function fileRows(task: Task | Subtask, width: number): string[] {
	// Older or hand-edited files may leave out a field
	const files = (task.relevantFiles ?? []).map((file) => ({
		path: file.path ?? '',
		action: file.action ?? '',
		description: file.description
	}));
	const pathWidth = Math.max(...files.map((file) => file.path.length));
	const actionWidth = Math.max(...files.map((file) => file.action.length));
	const lead = INDENT.length + actionWidth + 2;
	return files.flatMap((file) => {
		const action = file.action.padEnd(actionWidth);
		const start = `${INDENT}${theme.muted(action)}  `;
		const descWidth = width - lead - pathWidth - 2;
		if (!file.description) return [start + theme.text(file.path)];
		if (descWidth >= 20) {
			return [
				`${start}${theme.text(file.path.padEnd(pathWidth))}  ${theme.muted(fit(file.description, descWidth))}`
			];
		}
		return [
			start + theme.text(file.path),
			...wrapIndented(file.description, width, ' '.repeat(lead)).map((line) =>
				theme.muted(line)
			)
		];
	});
}

/** `requireUser  src/middleware/auth.ts` and how to use it underneath */
function infrastructureRows(task: Task | Subtask, width: number): string[] {
	return (task.existingInfrastructure ?? []).flatMap((item) => [
		`${INDENT}${theme.text(item.name ?? '')}  ${theme.muted(item.location ?? '')}`,
		...(item.usage ? wrapIndented(item.usage, width, INDENT.repeat(2)) : [])
	]);
}

/** One wrapped line per item, with the marker hanging */
function listRows(items: string[], marker: string, width: number): string[] {
	const hang = ' '.repeat(INDENT.length + marker.length + 1);
	return items.flatMap((item) =>
		wrapLine(`${INDENT}${marker} ${item}`, width, hang)
	);
}

/** `In   CRUD for the user's own bookmarks` / `Out  Sharing and tags` */
function scopeRows(task: Task | Subtask, width: number): string[] {
	const scope = task.scopeBoundaries;
	if (!scope) return [];
	const rows: string[] = [];
	const hang = ' '.repeat(INDENT.length + 5);
	if (scope.included) {
		rows.push(...wrapLine(`${INDENT}In   ${scope.included}`, width, hang));
	}
	if (scope.excluded) {
		rows.push(
			...wrapLine(`${INDENT}Out  ${scope.excluded}`, width, hang).map((line) =>
				theme.muted(line)
			)
		);
	}
	return rows;
}

/** Aligned rows: `2.2  ▶ in-progress  Sessions table…  after 2.1` */
function subtaskRows(
	parentId: string,
	subtasks: Subtask[],
	width: number
): string[] {
	const rows = subtasks.map((subtask) => {
		const id = fullSubtaskId(parentId, subtask.id);
		const deps = (subtask.dependencies ?? []).map((dep) =>
			resolveSubtaskDependency(parentId, dep)
		);
		return {
			id,
			status: subtask.status as TaskStatus,
			statusText: `x ${subtask.status}`,
			title: subtask.title,
			after: deps.length > 0 ? `after ${deps.join(', ')}` : ''
		};
	});
	const idWidth = Math.max(...rows.map((row) => row.id.length));
	const statusWidth = Math.max(...rows.map((row) => row.statusText.length));
	const afterWidth = Math.max(...rows.map((row) => row.after.length));
	const fixed = INDENT.length + idWidth + 2 + statusWidth + 2;
	// Drop the "after" column before cutting titles to almost nothing
	const showAfter = afterWidth > 0 && width - fixed - afterWidth - 2 >= 20;
	const titleRoom = Math.max(
		10,
		width - fixed - (showAfter ? afterWidth + 2 : 0)
	);
	const titleWidth = Math.min(
		titleRoom,
		Math.max(...rows.map((row) => row.title.length))
	);

	return rows.flatMap((row) => {
		const status =
			getStatusWithColor(row.status) +
			' '.repeat(statusWidth - row.statusText.length);
		const title = fit(row.title, titleWidth);
		const line = `${INDENT}${theme.brand(row.id.padEnd(idWidth))}  ${status}  ${title}`;
		if (!row.after) return [line];
		if (showAfter) {
			return [
				`${line}${' '.repeat(titleWidth - title.length)}  ${theme.muted(row.after)}`
			];
		}
		// Too narrow for the column: keep the dependencies on their own line
		return [line, theme.muted(' '.repeat(fixed) + row.after)];
	});
}

/** The subtasks section, saying which statuses it was filtered to */
function subtaskSection(
	parentId: string,
	subtasks: Subtask[],
	filter: TaskDetailOptions['subtaskFilter'],
	width: number
): string[] {
	if (filter) {
		const statuses = filter.statuses.join(' or ');
		if (subtasks.length === 0) {
			return [theme.muted(`No ${statuses} subtasks`)];
		}
		return [
			heading('Subtasks', `${subtasks.length} of ${filter.total} ${statuses}`),
			...subtaskRows(parentId, subtasks, width)
		];
	}
	const done = subtasks.filter((sub) => sub.status === 'done').length;
	return [
		heading('Subtasks', `${done} of ${subtasks.length} done`),
		...subtaskRows(parentId, subtasks, width)
	];
}

/** `Next: taskgraph set-status 2 done when it is finished` */
export function formatNextStep(
	action: SuggestedAction | null | undefined,
	width: number
): string[] {
	if (!action) return [];
	const line = `Next: ${theme.brand(action.command)} ${action.description}`;
	return wrapLine(line, width, '      ');
}

/**
 * Format everything `show` prints about one task or subtask.
 *
 * @param taskToShow - The task, or a subtask (pass `options.id` as `2.3`)
 * @param options - The ID as asked for, a subtask status filter, the width
 */
export function formatTaskDetail(
	taskToShow: Task | Subtask,
	options: TaskDetailOptions = {}
): string {
	const task = sanitizeForTerminal(taskToShow);
	const width = Math.max(
		30,
		Math.min(options.width ?? terminalWidth(), MAX_WIDTH)
	);
	const id = options.id ?? String(task.id);
	const label = id.includes('.') ? `Subtask ${id}` : `Task ${id}`;
	const sections: string[][] = [];

	sections.push([
		...header(label, task.title, width),
		...facts(task, width),
		...spendLine(task),
		...(options.prdSection ? [] : sourceLine(task, width))
	]);

	if (task.description)
		sections.push(body(task.description, width, options.rawText, ''));

	if (options.prdSection) {
		const { source, text } = options.prdSection;
		sections.push([
			heading('PRD', terminalSafe(source)),
			...terminalSafe(text)
				.split('\n')
				.map((line) => (line ? INDENT + line : line))
		]);
	}

	// Notes live in the details as timestamped blocks; show them apart
	const { text: details, notes } = splitNotes(task.details);
	const textSections: Array<[string, string | undefined]> = [
		['Details', details],
		['Test strategy', task.testStrategy],
		['Approach', task.implementationApproach]
	];
	for (const [title, text] of textSections) {
		if (text?.trim())
			sections.push([heading(title), ...body(text, width, options.rawText)]);
	}

	// The log of the work, above the commits it led to
	if (notes.length > 0) {
		sections.push([
			heading('Notes'),
			...noteRows(notes, width, options.rawText)
		]);
	}

	if (options.commits?.length) {
		sections.push([
			heading('Commits'),
			...options.commits.map(
				({ sha, subject }) =>
					`${INDENT}${theme.muted(sha)}  ${fit(terminalSafe(subject), width - INDENT.length - sha.length - 2)}`
			)
		]);
	}

	if (task.relevantFiles?.length) {
		sections.push([heading('Files'), ...fileRows(task, width)]);
	}
	if (task.existingInfrastructure?.length) {
		sections.push([
			heading('Existing code'),
			...infrastructureRows(task, width)
		]);
	}
	if (task.codebasePatterns?.length) {
		sections.push([
			heading('Patterns'),
			...listRows(task.codebasePatterns, '•', width)
		]);
	}
	if (task.scopeBoundaries?.included || task.scopeBoundaries?.excluded) {
		sections.push([heading('Scope'), ...scopeRows(task, width)]);
	}
	if (task.technicalConstraints?.length) {
		sections.push([
			heading('Constraints'),
			...listRows(task.technicalConstraints, '•', width)
		]);
	}
	// Numbered as `set-status --check` takes them
	const checklist = sanitizeForTerminal(
		options.checklist ?? buildChecklist(taskToShow, [])
	);
	if (checklist.items.length > 0) {
		sections.push([formatChecklist(checklist, width)]);
	}

	const subtasks = isSubtask(task) ? [] : (task.subtasks ?? []);
	// Before any status filter, so a filter that matches none still says so
	const subtaskTotal = options.subtaskFilter?.total ?? subtasks.length;
	if (subtaskTotal > 0) {
		sections.push(
			subtaskSection(String(task.id), subtasks, options.subtaskFilter, width)
		);
	}

	// Task text can come from a PRD or a GitHub issue; an agent reading this
	// must see where it starts and ends
	const shown = formatTaskData(
		sections.map((lines) => lines.join('\n')).join('\n\n'),
		options.fence ?? true
	);
	const next =
		options.nextStep === false
			? []
			: formatNextStep(
					getSuggestedActions(
						id,
						task.status,
						subtaskTotal > 0,
						options.blocked
					)[0],
					width
				);
	return next.length > 0 ? `${shown}\n\n${next.join('\n')}` : shown;
}
