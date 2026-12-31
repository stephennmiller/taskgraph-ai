/**
 * @fileoverview Layout helper utilities
 * Provides utilities for calculating dimensions, truncating text, and creating visual elements
 */

import { stripVTControlCharacters } from 'node:util';
import {
	LOOP_CHILD_ENV,
	PARALLEL_WORKER_ENV,
	shellDisablesTaskDataFence,
	shellRunsUnderClaudeCode
} from '@tm/core';
import chalk from 'chalk';
import { theme } from '../theme.js';

/** Largest width taken from `COLUMNS`, so a typo cannot crash padding with a huge repeat */
const MAX_ENV_COLUMNS = 1000;

/**
 * The width the user asked for, or undefined when nothing says: the stream's
 * own width when it is a terminal, else a positive integer in `COLUMNS`
 * (so `COLUMNS=120 taskgraph tags | less` still lays out at 120).
 */
function detectColumns(
	stream: { columns?: number } = process.stdout,
	env: NodeJS.ProcessEnv = process.env
): number | undefined {
	if (stream.columns && stream.columns > 0) return stream.columns;
	const fromEnv = env.COLUMNS?.trim();
	if (fromEnv && /^\d+$/.test(fromEnv)) {
		const columns = Number.parseInt(fromEnv, 10);
		if (columns > 0) return Math.min(columns, MAX_ENV_COLUMNS);
	}
	return undefined;
}

/**
 * Terminal width for laying out output: the stream's columns when it is a
 * terminal, else a positive integer from `COLUMNS`, else 80.
 */
export function terminalWidth(
	stream: { columns?: number } = process.stdout,
	env: NodeJS.ProcessEnv = process.env
): number {
	return detectColumns(stream, env) ?? 80;
}

/**
 * Whether to fence task text in `<task-data>`: only when stdout isn't a
 * terminal, since agents read a pipe and a person reads a TTY (#876).
 * Does not read `TASKGRAPH_NO_TASK_DATA_FENCE`. `list` and `show` apply
 * that shell opt-out separately; every other caller keeps this answer.
 */
export function fencesTaskData(
	stream: { isTTY?: boolean } = process.stdout
): boolean {
	return !stream.isTTY;
}

/**
 * Whether human `list`, `show` and `list --compact` should drop the
 * `<task-data>` lines. Only the shell value captured before project env
 * loading can do this. A loop or parallel child keeps the fences, and so
 * does a process Claude Code started (`CLAUDECODE` or
 * `CLAUDE_CODE_CHILD_SESSION` in the startup environment), because that
 * output is what Claude reads (#929).
 */
export function shellOptsOutOfTaskDataFence(): boolean {
	if (
		process.env[LOOP_CHILD_ENV] === '1' ||
		process.env[PARALLEL_WORKER_ENV] === '1' ||
		shellRunsUnderClaudeCode()
	) {
		return false;
	}
	return shellDisablesTaskDataFence();
}

/**
 * Usable width for boxes and tables: 95% of the terminal (or of `COLUMNS`),
 * or 100 columns when neither says (for example, piped to a file).
 */
export function getContentWidth(
	stream: { columns?: number } = process.stdout,
	env: NodeJS.ProcessEnv = process.env
): number {
	const columns = detectColumns(stream, env);
	return columns ? Math.floor(columns * 0.95) : 100;
}

export interface ColumnSpec {
	key: string;
	/** Fixed width including cell padding, or 'flex' for the column that takes the remaining space (one per table) */
	width: number | 'flex';
	/** Optional columns are hidden in ascending dropOrder when the table does not fit */
	dropOrder?: number;
	/**
	 * An optional column is hidden unless the flexible one keeps this width
	 * beside it. Default: `planColumns`' `flexMin`
	 */
	flexMin?: number;
}

interface ColumnPlan {
	keys: string[];
	widths: number[];
	hidden: string[];
}

/**
 * Fit table columns into a total width. Hides optional columns (lowest
 * dropOrder first) until the table fits, then gives the flexible column all
 * remaining space, going below `flexMin` (to 10) only once nothing is left
 * to hide. A column with its own `flexMin` is hidden unless the flexible
 * column keeps that much. Accounts for the vertical borders cli-table3 draws.
 */
export function planColumns(
	totalWidth: number,
	specs: ColumnSpec[],
	flexMin: number = 20
): ColumnPlan {
	const needed = (cols: ColumnSpec[], min: number) =>
		cols.reduce((sum, c) => sum + (c.width === 'flex' ? min : c.width), 0) +
		cols.length +
		1;

	let active = [...specs];
	const hidden: string[] = [];
	const droppable = specs
		.filter((c) => c.dropOrder !== undefined)
		.sort((a, b) => (a.dropOrder ?? 0) - (b.dropOrder ?? 0));

	for (const col of droppable) {
		if (needed(active, col.flexMin ?? flexMin) <= totalWidth) continue;
		active = active.filter((c) => c !== col);
		hidden.push(col.key);
	}

	const fixedSum = active.reduce(
		(sum, c) => sum + (c.width === 'flex' ? 0 : c.width),
		0
	);
	const flexWidth = Math.max(
		Math.min(flexMin, 10),
		totalWidth - fixedSum - active.length - 1
	);

	return {
		keys: active.map((c) => c.key),
		widths: active.map((c) => (c.width === 'flex' ? flexWidth : c.width)),
		hidden
	};
}

/**
 * Create a progress bar
 */
export function createProgressBar(
	completed: number,
	total: number,
	width: number = 30
): string {
	if (total === 0) {
		return theme.muted('No tasks');
	}

	const percentage = Math.round((completed / total) * 100);
	const filled = Math.round((completed / total) * width);
	const empty = width - filled;

	const bar = chalk.green('█').repeat(filled) + theme.muted('░').repeat(empty);

	return `${bar} ${chalk.cyan(`${percentage}%`)} (${completed}/${total})`;
}

const PLAIN_ASCII = /^[\x20-\x7e]*$/;
/** Characters a terminal draws two columns wide: CJK, Hangul, kana, emoji */
const WIDE =
	/\p{Emoji_Presentation}|\uFE0F|[\u1100-\u115F\u2E80-\u303E\u3041-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]/u;
let segmenter: Intl.Segmenter | undefined;

/** The characters as a reader sees them, each with its columns on screen */
function* graphemes(text: string): Generator<[string, number]> {
	segmenter ??= new Intl.Segmenter();
	for (const { segment } of segmenter.segment(text)) {
		yield [segment, WIDE.test(segment) ? 2 : 1];
	}
}

/** Columns the text takes on screen, not counting ANSI codes */
export function textWidth(text: string): number {
	const plain = stripVTControlCharacters(text);
	if (PLAIN_ASCII.test(plain)) return plain.length;
	let width = 0;
	for (const [, columns] of graphemes(plain)) width += columns;
	return width;
}

/** The start of plain `text` that fits in `width` columns */
export function sliceToWidth(text: string, width: number): string {
	if (PLAIN_ASCII.test(text)) return text.slice(0, Math.max(0, width));
	let end = 0;
	let used = 0;
	for (const [segment, columns] of graphemes(text)) {
		if (used + columns > width) break;
		used += columns;
		end += segment.length;
	}
	return text.slice(0, end);
}

/**
 * Wrap a line at spaces without counting ANSI codes, starting each
 * continuation line with `indent`.
 */
export function wrapLine(
	line: string,
	width: number,
	indent: string
): string[] {
	const lead = line.match(/^ */)?.[0] ?? '';
	const words = line.slice(lead.length).split(' ');
	const lines: string[] = [];
	let current = lead;
	let length = lead.length;
	let lineHasWord = false;

	for (const word of words) {
		const wordLength = textWidth(word);
		if (lineHasWord && length + 1 + wordLength > width) {
			lines.push(current);
			current = indent + word;
			length = indent.length + wordLength;
		} else {
			current += (lineHasWord ? ' ' : '') + word;
			length += (lineHasWord ? 1 : 0) + wordLength;
		}
		lineHasWord = true;
	}
	lines.push(current);
	return lines;
}

/**
 * An indented tree, one line per node: `line` draws each node after `lead`
 * (`├─ `, `└─ ` and the indent above them). `parent` is undefined for a root.
 * Iterative, so a long dependency chain can't overflow the stack
 */
export function drawTree<N>(
	roots: N[],
	childrenOf: (node: N) => N[],
	line: (node: N, lead: string, parent: N | undefined) => string
): string[] {
	const lines: string[] = [];
	const stack: { node: N; parent?: N; prefix: string; last: boolean }[] = [];
	const pushAll = (nodes: N[], parent: N | undefined, prefix: string) => {
		for (let i = nodes.length - 1; i >= 0; i--) {
			stack.push({
				node: nodes[i],
				parent,
				prefix,
				last: i === nodes.length - 1
			});
		}
	};
	pushAll(roots, undefined, '');
	for (let at = stack.pop(); at; at = stack.pop()) {
		const { node, parent, prefix, last } = at;
		lines.push(line(node, prefix + theme.muted(last ? '└─ ' : '├─ '), parent));
		pushAll(childrenOf(node), node, prefix + theme.muted(last ? '   ' : '│  '));
	}
	return lines;
}
