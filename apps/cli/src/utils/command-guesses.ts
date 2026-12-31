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

import { stripTerminalControls } from '@tm/core';

/**
 * Words and the command they mean. `$1` and `$2` are the arguments typed
 * after the word, with a placeholder for one that's missing; `$*` is all of
 * them as one quoted value.
 */
const GUESSES: readonly [string, string][] = [
	['begin claim work take', 'set-status $1 in-progress'],
	['done complete completed finish close mark check', 'set-status $1 done'],
	['reopen unclaim release', 'set-status $1 pending'],
	['add new create', 'add-task $*'],
	['delete rm remove del', 'remove-task $1'],
	['edit edit-task change modify', "update $1 --prompt='<change>'"],
	['rename set-title', "update $1 --title='<title>'"],
	['priority set-priority prioritize', 'update $1 --priority=$2'],
	['assign', 'update $1 --assignee=$2'],
	['view get info details describe open', 'show $1'],
	['search find grep', 'list --search $*'],
	['depends link block', 'depend $1 $2'],
	['tasks ls-tasks progress stats board report summary burndown', 'list'],
	['plan import prd parse', 'parse-prd $1'],
	['commands man', '--help']
];

const PLACEHOLDERS: Record<string, [string, string]> = {
	'update $1 --priority=$2': ['<id>', '<high|medium|low>'],
	'update $1 --assignee=$2': ['<id>', '<login>'],
	'depend $1 $2': ['<id>', '<needs-id>'],
	'parse-prd $1': ['<file>', '']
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
			: (guessCommand(after) ?? (isId(next) ? `show ${next}` : undefined));
	}
	if (isId(word)) return `show ${word}`;
	const command = GUESSES.find(([words]) =>
		words.split(' ').includes(word)
	)?.[1];
	if (!command) return undefined;
	const [first, second] = PLACEHOLDERS[command] ?? ['<id>', ''];
	const filled: Record<string, string> = {
		'$*': values.length ? shellWord(values.join(' ')) : "'<text>'",
		$1: values[0] ? shellWord(values[0]) : first,
		$2: values[1] ? shellWord(values[1]) : second
	};
	// One pass: a `$1` in the typed text must stay text, or it breaks the quotes
	return command.replace(/\$[*12]/g, (slot) => filled[slot]);
}

const isId = (word: string) => /^\d+(\.\d+)?$/.test(word);

/**
 * Commander's spelling suggestions worth showing: ones that start as the
 * typed word does. It offers `init` for `finish`, three edits away.
 * @param suggestion - `show`, or `one of move, note`
 */
export function likelyTypos(typed: string, suggestion: string): string[] {
	return suggestion
		.replace(/^one of /, '')
		.split(', ')
		.filter((name) => name[0] === typed[0]?.toLowerCase());
}
