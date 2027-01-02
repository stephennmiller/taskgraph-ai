/**
 * @fileoverview Centralized error handling utilities for CLI
 * Every CLI error prints the same two lines: what went wrong, then what to
 * do about it.
 *
 *   ✗ Task 99 not found
 *     Run taskgraph list to see task IDs
 */

import {
	describePermissionError,
	MISSING_TAG_HINT,
	stripTerminalControls
} from '@tm/core';
import chalk from 'chalk';
import { theme } from '../ui/theme.js';
import {
	DAILY_COMMANDS_HINT,
	guessCommand,
	likelyTypos
} from './command-guesses.js';
import { rememberError } from './json-output.js';
import {
	oldShortFlagHint,
	swallowedFlagHint,
	typedOldShortFlagHint
} from './old-short-flags.js';

/**
 * Check if debug mode is enabled via environment variable
 * Only returns true when DEBUG is explicitly set to 'true' or '1'
 *
 * @returns True if debug mode is enabled
 */
export function isDebugMode(): boolean {
	return process.env.DEBUG === 'true' || process.env.DEBUG === '1';
}

/** What went wrong, and (optionally) the next thing to try */
export interface ErrorMessage {
	message: string;
	/** Commands inside `backticks` are highlighted */
	hint?: string;
}

/** Error codes that only say "something failed" and wrap a more useful cause */
const WRAPPER_CODES = new Set([
	'UNKNOWN_ERROR',
	'INTERNAL_ERROR',
	'STORAGE_ERROR'
]);

/** Hints for errors that carry a TaskGraphError code */
const HINTS_BY_CODE: Record<string, string> = {
	TASK_NOT_FOUND: 'Run `taskgraph list` to see task IDs',
	JSON_PARSE_ERROR:
		'Nothing was changed; fix the file or restore it from version control'
};

/**
 * Turn any thrown value into one message and an optional hint.
 * Walks past generic wrappers ("Failed to get task list") to the cause that
 * says what actually went wrong.
 */
export function describeError(error: any, hint?: string): ErrorMessage {
	let current = error;
	while (
		current?.cause &&
		typeof current.code === 'string' &&
		WRAPPER_CODES.has(current.code)
	) {
		current = current.cause;
	}

	const denied = describePermissionError(current);
	if (denied) return { ...denied, message: cleanMessage(denied.message) };

	const raw =
		typeof current?.getUserMessage === 'function'
			? current.getUserMessage()
			: typeof current?.getSanitizedDetails === 'function'
				? current.getSanitizedDetails().message
				: (current?.message ?? String(current));

	const message = cleanMessage(raw);
	// Older code can attach the fix to the error it throws
	const ownHint =
		typeof current?.hint === 'string' ? (current.hint as string) : undefined;
	return {
		message,
		hint: hint ?? ownHint ?? defaultHint(message, current?.code)
	};
}

/** "Subtask 3.9 not found": its parent is the place to look */
const MISSING_SUBTASK = /\bsubtask (\d+)\.\d+ not found\b/i;
/** "Task 9 not found", not "Tasks file not found" */
const MISSING_TASK = /\btask\b(?!\s+file).*\bnot found\b/i;
/** 'Tag "x" not found', 'Source tag "x" not found' */
const MISSING_TAG = /^(source |target )?tag\b.*\bnot found\b/i;
/** 'Tag "x" already exists', 'Target tag "x" already exists' */
const DUPLICATE_TAG = /^(source |target )?tag\b.*\balready exists\b/i;

/**
 * The next step for an error the caller gave no hint for: by code first, then
 * by the wording older code uses in plain Errors.
 */
function defaultHint(message: string, code?: string): string | undefined {
	if (code && HINTS_BY_CODE[code]) {
		return HINTS_BY_CODE[code];
	}
	// Before the task checks: a tag named "task-old" mentions "task"
	if (MISSING_TAG.test(message) || DUPLICATE_TAG.test(message)) {
		return MISSING_TAG_HINT;
	}
	const subtask = MISSING_SUBTASK.exec(message);
	if (subtask) {
		return `Run \`taskgraph show ${subtask[1]}\` to see its subtasks`;
	}
	if (MISSING_TASK.test(message)) {
		return HINTS_BY_CODE.TASK_NOT_FOUND;
	}
	return undefined;
}

/**
 * Strip the noise older code adds around a message and word the same failure
 * the same way everywhere: no leading "Error:" (the red mark already says
 * it), no trailing period, "Task 9" rather than "Parent task with ID 9", and
 * "not found" rather than "does not exist".
 */
function cleanMessage(message: string): string {
	// Messages can quote task text or a model's reply: no escape sequences
	const text = stripTerminalControls(message)
		.trim()
		.replace(/^(error:\s*)+/i, '')
		.replace(/\.$/, '')
		.replace(/\b(task|subtask) with ID "?([\d.]+)"?/gi, '$1 $2')
		.replace(/^(source |parent )+task\b/i, 'Task')
		.replace(/\bdoes not exist$/i, 'not found');
	return text;
}

/**
 * Render an error as two lines: a red mark with the message, then a dim hint
 * with any `command` in brand color so it stands out and reads as copyable.
 */
export function formatErrorMessage({ message, hint }: ErrorMessage): string {
	let output = `${chalk.red('✗')} ${message}`;
	if (hint) {
		// A hint can name a path
		const styled = stripTerminalControls(hint)
			.split(/`([^`]+)`/)
			.map((part, i) => (i % 2 === 1 ? theme.brand(part) : theme.muted(part)))
			.join('')
			.replaceAll('\n', '\n  ');
		output += `\n  ${styled}`;
	}
	return output;
}

/** Commands whose work `loop` does, with the extra `loop` flags each needs */
const REMOVED_COMMANDS: Record<string, string> = {
	start: '',
	autopilot: ' --prompt tdd'
};

/** `loop` flags removed with `loop --parallel` */
const REMOVED_LOOP_FLAG =
	/^unknown option '(--(?:parallel|merge|container|container-image))(?:=.*)?'/i;

/** Words that no command answers, and what to do instead */
const NO_SUCH_COMMAND: readonly [RegExp, string][] = [
	[
		/^(undo|revert|rollback)$/i,
		'There is no undo; `git diff .taskgraph` shows what you changed'
	],
	[
		/^(mcp|serve|server)$/i,
		'The MCP server was removed in 0.65.0; `taskgraph doctor` finds an old entry'
	]
];

/**
 * Restyle an error Commander raised while parsing arguments ("error: unknown
 * command 'shwo'\n(Did you mean show?)") into the same two lines as every
 * other error, turning Commander's suggestion into the hint.
 *
 * @param text - What Commander would have printed
 * @param commandPath - The subcommand that rejected its arguments ("tags use"),
 *   or undefined for the top-level program
 * @param args - The arguments Commander was parsing (`["start", "3"]`), so a
 *   removed command can point at its replacement with the same task ID
 */
export function describeCommanderError(
	text: string,
	commandPath?: string,
	args: readonly string[] = []
): ErrorMessage {
	const [first = '', ...rest] = text.trim().split('\n');
	const reason = first
		.replace(/^error:\s*/i, '')
		// "option '-s, --status <status>' argument missing" -> "--status needs a value"
		.replace(
			/^option '(?:-\w, )?(--[\w-]+)[^']*' argument missing$/i,
			'$1 needs a value'
		);
	const message = reason.charAt(0).toUpperCase() + reason.slice(1);
	const suggestion = /\(Did you mean (.+?)\?\)/.exec(rest.join(' '))?.[1];

	const [name = '', ...after] = args;
	if (
		!commandPath &&
		/^unknown command/i.test(reason) &&
		Object.hasOwn(REMOVED_COMMANDS, name)
	) {
		// The removed commands took the ID as `[id]`, `--id <id>` or `-i <id>`
		const flag = after.findIndex((a) => a === '--id' || a === '-i');
		const id =
			flag >= 0
				? after[flag + 1]
				: (after.find((a) => a.startsWith('--id='))?.slice(5) ?? after[0]);
		const safeId =
			id && !id.startsWith('-')
				? stripTerminalControls(id, { singleLine: true }).replaceAll('`', '')
				: '';
		const loop = `\`taskgraph loop -n 1 --id ${safeId || '<id>'}${REMOVED_COMMANDS[name]}\``;
		return {
			message: `Command '${name}' was removed`,
			// Most people who type `start 1` now mean to do it themselves
			hint:
				name === 'start'
					? `Try \`taskgraph set-status ${safeId || '<id>'} in-progress\`, or ${loop} to have Claude do it`
					: `Run ${loop} instead`
		};
	}

	const loopFlag =
		commandPath === 'loop' && REMOVED_LOOP_FLAG.exec(reason)?.[1];
	if (loopFlag) {
		return {
			message: `loop ${loopFlag} was removed`,
			hint: 'To build ready tasks side by side, run `/taskgraph:build` in Claude Code'
		};
	}

	// `expand 3 -f` (unknown now), `research 'q' -t` (now --tag, which needs
	// a value) and `research 'q' -t --save out.md` (--tag took `--save`): the
	// letter meant something else here before #1155
	const raw = first.replace(/^error:\s*/i, '');
	const unknown = /^unknown option '-(\w)/i.exec(raw)?.[1];
	const needsValue = /^option '-(\w), .* argument missing$/i.exec(raw)?.[1];
	const oldFlagHint =
		commandPath &&
		(unknown
			? oldShortFlagHint(commandPath, unknown)
			: needsValue
				? typedOldShortFlagHint(commandPath, needsValue)
				: /^too many arguments/i.test(raw) && swallowedFlagHint(commandPath));

	let hint: string | undefined;
	if (oldFlagHint) {
		hint = oldFlagHint;
	} else if (/^unknown command/i.test(reason)) {
		const guess = commandPath ? undefined : guessCommand(args);
		const typos = suggestion
			? likelyTypos(args[0] ?? suggestion, suggestion)
			: [];
		const instead = commandPath
			? undefined
			: NO_SUCH_COMMAND.find(([word]) => word.test(name))?.[1];
		hint =
			instead ??
			(guess
				? `Try \`taskgraph ${guess}\``
				: typos.length > 0
					? `Did you mean ${typos.map((typo) => `\`taskgraph ${typo}\``).join(' or ')}?`
					: commandPath
						? `Run \`taskgraph ${commandPath} --help\` to see its commands`
						: DAILY_COMMANDS_HINT);
	} else if (
		commandPath === 'list' &&
		/^unknown option '--done'$/i.test(reason)
	) {
		hint = 'Did you mean `taskgraph list done`?';
	} else if (!commandPath && /^unknown option '-v'$/i.test(reason)) {
		hint = 'Did you mean `taskgraph --version`?';
	} else if (suggestion) {
		hint = `Did you mean \`${suggestion}\`?`;
	} else if (commandPath) {
		hint = `Run \`taskgraph ${commandPath} --help\` to see its options`;
	}

	return { message: cleanMessage(message), hint };
}

/**
 * The next step to suggest when an AI-backed command fails for a reason the
 * user can act on; undefined falls back to the default hint for the error
 * (e.g. listing tasks when an ID isn't found).
 */
export function aiErrorHint(error: unknown): string | undefined {
	const message = (error as { message?: string })?.message ?? '';
	if (/isn't signed in$/i.test(message)) {
		return 'Run `claude auth login`, then try again';
	}
	if (/^Claude Code not found\b/.test(message)) {
		return 'Install it with `npm install -g @anthropic-ai/claude-code`, then run `claude auth login`';
	}
	if (/^Claude Code\b.* is too old;/.test(message)) {
		return 'Run `claude update`, then try again';
	}
	if (/overloaded|rate limit|\b(429|529)\b/i.test(message)) {
		return 'Claude is busy. Wait a minute and try again';
	}
	if (/empty stream response|did not return a valid/i.test(message)) {
		return 'Try again, or reword the prompt';
	}
	// Claude Code stops a call at claudeCode.maxTurns (6 by default)
	if (/max(imum)?[ _-]?(number of )?turns/i.test(message)) {
		return 'Raise claudeCode.maxTurns in .taskgraph/config.json, or try again';
	}
	return undefined;
}

/** Every error the CLI prints goes through here, so a JSON run can repeat it */
export function writeError(
	error: ErrorMessage,
	write: (text: string) => void = console.error
): void {
	rememberError(error);
	write(formatErrorMessage(error));
}

/** Print an error message (and hint) to stderr */
export function printError(message: string, hint?: string): void {
	writeError({ message: cleanMessage(message), hint });
}

/**
 * Display an error to the user with optional stack trace in debug mode
 * Handles both TaskGraphError instances and regular errors
 *
 * @param error - The error to display
 * @param options - Display options
 */
export function displayError(
	error: any,
	options: {
		/** Skip exit, useful when caller wants to handle exit */
		skipExit?: boolean;
		/** Force show stack trace regardless of debug mode */
		forceStack?: boolean;
		/** Next step to suggest, overriding the default for the error's code */
		hint?: string;
	} = {}
): void {
	writeError(describeError(error, options.hint));

	// Show stack trace in debug mode or if forced
	if ((isDebugMode() || options.forceStack) && error?.stack) {
		console.error(theme.muted('\nStack trace:'));
		console.error(theme.muted(error.stack));
	}

	// Exit if not skipped
	if (!options.skipExit) {
		process.exit(1);
	}
}
