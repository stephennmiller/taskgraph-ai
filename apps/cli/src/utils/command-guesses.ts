/**
 * @fileoverview The command for a word people try that isn't one, filled in
 * with what they typed:
 *
 *   ✗ Unknown command 'done'
 *     Try `taskgraph set-status 1 done`
 *
 * Commander's own suggestion compares spelling only, so it answered `finish`
 * with `init` and `delete` with `depend`. These are hints, never aliases: a
 * guess doesn't run anything.
 */

import { canonicalTaskId, stripTerminalControls } from '@tm/core';

/**
 * Words and the command they mean. `$1` and `$2` are the arguments typed
 * after the word, with a placeholder for one that's missing; `$*` is all of
 * them as one quoted value, and `$+` all but the first.
 */
const GUESSES: readonly [string, string][] = [
	['begin claim work take', 'set-status $1 in-progress'],
	['done complete completed finish close mark check', 'set-status $1 done'],
	['reopen unclaim release', 'set-status $1 pending'],
	['cancel drop wontfix abandon', 'set-status $1 cancelled'],
	['skip pause hold defer postpone snooze', 'set-status $1 deferred'],
	['comment log', 'note $1 $+'],
	['split breakdown decompose', 'expand $1'],
	['subtask', 'add-subtask $1 --title=$+'],
	['subtasks', 'show $1'],
	['current wip active doing', 'list in-progress'],
	['todo todos pending', 'list pending'],
	['today', 'next'],
	['mine me my', 'list --mine'],
	['add new create', 'add-task $*'],
	['delete rm remove del', 'remove-task $1'],
	['edit edit-task change modify', "update $1 --prompt='<change>'"],
	['rename set-title', "update $1 --title='<title>'"],
	['priority set-priority prioritize', 'update $1 --priority=$2'],
	['assign', 'update $1 --assignee=$2'],
	['view get info details describe open', 'show $1'],
	['search find grep', 'list --search $*'],
	['depends dep deps dependency link block', 'depend $1 $2'],
	['tasks ls-tasks progress stats board report summary burndown', 'list'],
	['plan import prd parse', 'parse-prd $1'],
	['sync push', 'issues push'],
	['pull', 'issues pull'],
	['jira gitlab', 'issues status'],
	['export', 'list --json'],
	['config settings', 'models'],
	['login signin auth', 'doctor'],
	['install setup', 'init'],
	['lint validate verify', 'fix-dependencies --check'],
	['restore', 'archive restore $1'],
	['version', '--version'],
	['commands man', '--help']
];

const PLACEHOLDERS: Record<string, [string, string]> = {
	'update $1 --priority=$2': ['<id>', '<high|medium|low>'],
	'update $1 --assignee=$2': ['<id>', '<login>'],
	'depend $1 $2': ['<id>', '<needs-id>'],
	'parse-prd $1': ['<file>', ''],
	'note $1 $+': ['<id>', "'<text>'"],
	'add-subtask $1 --title=$+': ['<id>', "'<title>'"]
};

/** One typed word as it can be pasted back: quoted unless it is plain */
function shellWord(word: string): string {
	const clean = stripTerminalControls(word, { singleLine: true }).replaceAll(
		'`',
		''
	);
	return /^[\w./,:@-]+$/.test(clean)
		? clean
		: `'${clean.replaceAll("'", "'\\''")}'`;
}

/**
 * The command to try for an unknown one, without `taskgraph`
 * @param args - What was typed: the word, then its arguments
 */
export function guessCommand(args: readonly string[]): string | undefined {
	const [typed = '', ...after] = args;
	const word = typed.toLowerCase();
	const values = after.filter((arg) => !arg.startsWith('-'));
	// `task add Fix login`, and `task 3`
	if (word === 'task') {
		const [next] = values;
		return next === undefined
			? 'list'
			: (guessCommand(after) ??
					(isId(next) ? `show ${canonicalTaskId(next)}` : undefined));
	}
	if (isId(word)) return `show ${canonicalTaskId(word)}`;
	const [next = ''] = values;
	// `dep add 2 1`, `comment add 3 text`
	if (/^(dep|deps|dependency|subtask|comment)$/.test(word) && next === 'add') {
		values.shift();
	}
	// `jira push`, `gitlab import`
	if (
		/^(jira|gitlab|sync)$/.test(word) &&
		/^(push|pull|import|status)$/.test(next)
	) {
		return `issues ${next}`;
	}
	// Alone it may mean issues; with a file it means a PRD
	if (word === 'import' && (!next || next === 'issues')) return 'issues import';
	// `assign octocat 1`, `priority high 1`
	if (
		/^(assign|priority|set-priority|prioritize)$/.test(word) &&
		!isId(next) &&
		isId(values[1] ?? '')
	) {
		values.unshift(...values.splice(1, 1));
	}
	const command = GUESSES.find(([words]) =>
		words.split(' ').includes(word)
	)?.[1];
	if (!command) return undefined;
	const [first, second] = PLACEHOLDERS[command] ?? ['<id>', ''];
	const filled: Record<string, string> = {
		'$*': values.length ? shellWord(values.join(' ')) : "'<text>'",
		'$+': values.length > 1 ? shellWord(values.slice(1).join(' ')) : second,
		$1: values[0] ? shellWord(values[0]) : first,
		$2: values[1] ? shellWord(values[1]) : second
	};
	// One pass: a `$1` in the typed text must stay text, or it breaks the quotes
	return command.replace(/\$[*+12]/g, (slot) => filled[slot]);
}

const isId = (word: string) => canonicalTaskId(word) !== undefined;

/** Shown for a word nothing matches: most people want one of these */
export const DAILY_COMMANDS_HINT = [
	"Every day: `next`, `list`, `show 3`, `set-status 3 done`, `add-task '<title>'`",
	'Run `taskgraph --help` to see all commands'
].join('\n');

/** Kept working for scripts, but `tags <…>` replaced them */
const RETIRED = /^(add|use|rename|copy|delete)-tag$/;

/** Single-letter edits between two words; two swapped letters are one */
function editDistance(a: string, b: string): number {
	const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)];
	for (let i = 1; i <= a.length; i++) {
		rows[i] = [i];
		for (let j = 1; j <= b.length; j++) {
			rows[i][j] = Math.min(
				rows[i - 1][j] + 1,
				rows[i][j - 1] + 1,
				rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
			);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
				rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
			}
		}
	}
	return rows[a.length][b.length];
}

/**
 * Commander's spelling suggestions worth showing: ones a slip of the finger
 * away. It allows three edits, so it offered `init` for `finish`, `show` for
 * `ship` and `move` for `me`, which are other words, not typos.
 * @param suggestion - `show`, or `one of move, note`
 */
export function likelyTypos(typed: string, suggestion: string): string[] {
	const word = typed.toLowerCase();
	return suggestion
		.replace(/^one of /, '')
		.split(', ')
		.filter(
			(name) =>
				name[0] === word[0] &&
				!RETIRED.test(name) &&
				editDistance(word, name) <= (word.length > 5 ? 2 : 1)
		);
}
