/**
 * @fileoverview What the tasks.json merge driver did, printed inside
 * `git merge` / `git pull` output, e.g.
 *
 *   ✓ Merged tasks.json; renumbered incoming 3 → 5, 1.2 → 1.4 · feature: 2 → 3
 *
 * or, when this branch's new task took an ID the incoming branch removed:
 *
 *   ✓ Merged tasks.json; renumbered ours 2 → 3
 *
 * or, when one branch added a dependency on a task the other removed:
 *
 *   ✓ Merged tasks.json; dropped dependencies on removed tasks: 5 → 2
 *
 * or, when both branches changed the same field:
 *
 *   ✗ 2 changes to tasks.json clash; kept this branch's values
 *     1    status  done · incoming: in-progress
 *     1.1  title   Ours sub · incoming: Theirs sub
 *   Edit .taskgraph/tasks/tasks.json to choose, then git add it
 *
 * with a line above the last one when a value was too long to print whole:
 *
 *   See the incoming file: git show :3:.taskgraph/tasks/tasks.json
 *
 * or, when the incoming branch archived an ID this branch reused:
 *
 *   ✗ 1 change to archive.json clashes; kept this branch's value
 *     9  archived on the incoming branch; this branch has another task 9
 *   Run taskgraph move --from=9 --to=<free ID>, then git add both files
 *
 * and how `init --merge-driver` set it up:
 *
 *   ✓ Git now merges tasks.json by task
 *     .gitattributes  routes tasks.json to the driver; commit it
 *     .git/config     turns it on here; each clone runs init --merge-driver
 */

import path from 'node:path';
import { sanitizeForTerminal } from '@tm/core';
import chalk from 'chalk';
import { terminalWidth } from '../layout/helpers.js';
import { theme } from '../theme.js';

export interface MergeRenumberedRow {
	tag: string;
	from: string;
	to: string;
	/** Set when the task was this branch's; absent for an incoming one */
	side?: 'ours';
}

export interface MergeConflictRow {
	tag: string;
	id?: string;
	field: string;
	kind: 'changed-both' | 'removed-ours' | 'removed-theirs' | 'archived-theirs';
	ours: unknown;
	theirs: unknown;
}

/** A dependency the merge took out: task `id` depended on removed `dependency` */
export interface MergeDroppedRow {
	tag: string;
	id: string;
	dependency: string;
}

/** The tag every project has; its name is left out of the output */
const DEFAULT_TAG = 'master';

const fit = (text: string, width: number) =>
	text.length > width ? `${text.slice(0, Math.max(1, width - 1))}…` : text;

/** `3 → 5, 1.2 → 1.4 · feature: 2 → 3`, cut to `width` with `+N more` */
function describeRenumbered(rows: MergeRenumberedRow[], width: number): string {
	const byTag = new Map<string, string[]>();
	for (const row of rows) {
		byTag.set(row.tag, [
			...(byTag.get(row.tag) ?? []),
			`${row.from} → ${row.to}`
		]);
	}
	const groups = [...byTag].map(([tag, moves]) =>
		tag === DEFAULT_TAG
			? moves
			: moves.map((m, i) => (i === 0 ? `${tag}: ${m}` : m))
	);

	// Build the line one move at a time so a cut never splits a move
	let text = '';
	let shown = 0;
	for (const [g, moves] of groups.entries()) {
		for (const [i, move] of moves.entries()) {
			const sep = shown === 0 ? '' : i === 0 && g > 0 ? ' · ' : ', ';
			const rest = rows.length - shown - 1;
			const more = rest > 0 ? `, +${rest} more` : '';
			if (shown > 0 && (text + sep + move + more).length > width) {
				return `${text}, +${rows.length - shown} more`;
			}
			text += sep + move;
			shown++;
		}
	}
	return text;
}

/** `incoming 3 → 5; ours 2 → 4`, each side's moves cut to what's left */
function describeSides(rows: MergeRenumberedRow[], width: number): string {
	const parts: string[] = [];
	for (const side of ['incoming', 'ours'] as const) {
		const moves = rows.filter((row) => (row.side ?? 'incoming') === side);
		if (moves.length === 0) continue;
		const used = parts.join('; ').length + (parts.length ? 2 : 0);
		const lead = `${side} `;
		parts.push(lead + describeRenumbered(moves, width - used - lead.length));
	}
	return parts.join('; ');
}

/**
 * The one line for a merge that renumbered tasks. Empty when nothing was
 * renumbered: a clean merge is a non-event and prints nothing.
 *
 * @param clean - false when the merge also conflicted; the line is then a
 *   muted note under the conflict report rather than a ✓ result
 */
export function formatMergeRenumbered(
	rows: MergeRenumberedRow[],
	clean = true,
	width = terminalWidth()
): string {
	rows = sanitizeForTerminal(rows);
	if (rows.length === 0) return '';
	if (!clean) {
		const lead = 'Renumbered ';
		return theme.muted(lead + describeSides(rows, width - lead.length));
	}
	const lead = '✓ Merged tasks.json; renumbered ';
	return `${chalk.green('✓')}${lead.slice(1)}${describeSides(rows, width - lead.length)}`;
}

/**
 * The one line for dependencies the merge dropped because the other branch
 * removed their target, as `<task> → <removed task>`. Empty when there are
 * none.
 *
 * @param clean - false when the merge also conflicted, as in
 *   formatMergeRenumbered
 */
export function formatMergeDropped(
	rows: MergeDroppedRow[],
	clean = true,
	width = terminalWidth()
): string {
	rows = sanitizeForTerminal(rows);
	if (rows.length === 0) return '';
	const moves = rows.map((row) => ({
		tag: row.tag,
		from: row.id,
		to: row.dependency
	}));
	if (!clean) {
		const lead = 'Dropped dependencies on removed tasks: ';
		return theme.muted(lead + describeRenumbered(moves, width - lead.length));
	}
	const lead = '✓ Merged tasks.json; dropped dependencies on removed tasks: ';
	return `${chalk.green('✓')}${lead.slice(1)}${describeRenumbered(moves, width - lead.length)}`;
}

const show = (value: unknown): string => {
	if (value === undefined) return 'none';
	if (typeof value === 'string') return value.replace(/\s+/g, ' ');
	return JSON.stringify(value);
};

const INCOMING = ' · incoming: ';

/**
 * `ours` and `theirs` cut to share `width`, each getting what the other
 * doesn't need, so a long value never pushes the incoming one off the line
 */
function fitBoth(ours: string, theirs: string, width: number) {
	const half = Math.floor(width / 2);
	const oursWidth = Math.max(half, width - theirs.length);
	const oursText = fit(ours, oursWidth);
	return [oursText, fit(theirs, width - oursText.length)];
}

/**
 * The clash report, for stderr.
 *
 * @param tasksFile - The path git passed (`%P`): tasks.json or archive.json
 * @param renumbered - Incoming items that were also renumbered, as a note
 * @param dropped - Dependencies on removed tasks that were dropped, as a note
 */
export function formatMergeConflicts(
	conflicts: MergeConflictRow[],
	tasksFile: string,
	renumbered: MergeRenumberedRow[] = [],
	width = terminalWidth(),
	dropped: MergeDroppedRow[] = []
): string {
	conflicts = sanitizeForTerminal(conflicts);
	renumbered = sanitizeForTerminal(renumbered);
	const count = conflicts.length;
	const name = path.basename(tasksFile);
	const head =
		count === 1
			? `${chalk.red('✗')} 1 change to ${name} clashes; kept this branch's value`
			: `${chalk.red('✗')} ${count} changes to ${name} clash; kept this branch's values`;

	const label = (row: MergeConflictRow) => {
		if (row.id === undefined) return `tag ${row.tag}`;
		return row.tag === DEFAULT_TAG ? row.id : `${row.tag} ${row.id}`;
	};
	const idWidth = Math.max(...conflicts.map((row) => label(row).length));
	const fieldWidth = Math.max(
		0,
		...conflicts
			.filter((row) => row.kind === 'changed-both')
			.map((row) => row.field.length)
	);

	let cut = false;
	const rows = conflicts.map((row) => {
		const indent = `  ${label(row).padEnd(idWidth)}  `;
		if (row.kind === 'removed-ours') {
			return `${indent}removed here, changed on the incoming branch; kept it`;
		}
		if (row.kind === 'removed-theirs') {
			return `${indent}removed on the incoming branch, changed here; kept it`;
		}
		if (row.kind === 'archived-theirs') {
			return `${indent}archived on the incoming branch; this branch has another task ${row.id}`;
		}
		// Cut the plain text, then color it, so ANSI codes never count
		const field = `${indent}${row.field.padEnd(fieldWidth)}  `;
		const values = [show(row.ours), show(row.theirs)] as const;
		const [ours, theirs] = fitBoth(
			...values,
			width - field.length - INCOMING.length
		);
		if (ours !== values[0] || theirs !== values[1]) cut = true;
		return `${field}${ours}${theme.muted(INCOMING + theirs)}`;
	});

	const notes = [
		formatMergeRenumbered(renumbered, false, width),
		formatMergeDropped(dropped, false, width)
	].filter(Boolean);
	// Renumbering this branch's task frees the ID for the archived one
	const reused = conflicts.filter((row) => row.kind === 'archived-theirs');
	const from = reused.length === 1 ? reused[0].id : '<id>';
	const tag =
		reused.length === 1 && reused[0].tag !== DEFAULT_TAG
			? ` --tag=${reused[0].tag}`
			: '';
	const fix =
		reused.length > 0
			? `Run taskgraph move --from=${from} --to=<free ID>${tag}, then git add both files`
			: `Edit ${tasksFile} to choose, then git add it`;
	// Stage 3 is the incoming side in a merge, a rebase and a cherry-pick
	const see = cut
		? [theme.muted(`See the incoming file: git show :3:${tasksFile}`)]
		: [];
	return [head, ...rows, ...notes, ...see, theme.muted(fix)].join('\n');
}

export type MergeDriverSetup = {
	attributes: 'created' | 'updated' | 'unchanged' | 'kept';
	config: 'set' | 'unchanged' | 'kept';
};

/**
 * What `init --merge-driver` changed, or one line when nothing did. A merge
 * setup the user made themselves is left alone and named, with how to
 * switch to TaskGraph's.
 */
export function formatMergeDriverSetup(setup: MergeDriverSetup): string {
	if (setup.attributes === 'unchanged' && setup.config === 'unchanged') {
		return 'The tasks.json merge driver is already set up';
	}
	const kept = setup.attributes === 'kept' || setup.config === 'kept';
	const lines = [
		kept
			? `${chalk.yellow('!')} Kept your own tasks.json merge setup`
			: `${chalk.green('✓')} Git now merges tasks.json by task`
	];
	if (setup.attributes === 'kept') {
		lines.push(
			`  .gitattributes  ${theme.muted("has its own tasks.json merge line; delete it for TaskGraph's")}`
		);
	} else if (setup.attributes !== 'unchanged') {
		lines.push(
			`  .gitattributes  ${theme.muted('routes tasks.json and archive.json to it; commit it')}`
		);
	}
	if (setup.config === 'kept') {
		lines.push(
			`  .git/config     ${theme.muted("merge.taskgraph.driver is yours; unset it for TaskGraph's")}`
		);
	} else if (setup.config === 'set') {
		lines.push(
			`  .git/config     ${theme.muted('turns it on here; each clone runs init --merge-driver')}`
		);
	}
	return lines.join('\n');
}
