import { TaskGraphError } from '@tm/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAILY_COMMANDS_HINT } from './command-guesses.js';
import {
	aiErrorHint,
	describeCommanderError,
	describeError,
	displayError,
	formatErrorMessage,
	printError
} from './error-handler.js';

// Strip ANSI codes so assertions read like the terminal does
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

const formatCommanderError = (
	...args: Parameters<typeof describeCommanderError>
) => formatErrorMessage(describeCommanderError(...args));

describe('describeError', () => {
	it('strips terminal escapes from a path in a denied message and a hint', () => {
		const denied = describeError(
			new Error("EACCES: permission denied, open '/srv/\u001b[31mX/a.json'")
		);
		expect(denied.message).toBe("Can't open /srv/X/a.json: permission denied");
		expect(
			formatErrorMessage({ message: 'm', hint: 'Edit \u001b]0;t\u0007a.json' })
		).not.toMatch(/\u001b\]|\u0007/);
	});

	it.each([
		["EACCES: permission denied, mkdir '/srv/app/tasks.json.lock'", 'create'],
		[
			"EPERM: operation not permitted, unlink '/srv/app/tasks.json.lock'",
			'delete'
		],
		[
			"Failed to read file x: EACCES: permission denied, open '/srv/app/tasks.json.lock'",
			'open'
		]
	])('says a permission error in plain words: %s', (message, verb) => {
		expect(describeError(new Error(message))).toEqual({
			message: `Can't ${verb} /srv/app/tasks.json.lock: permission denied`,
			hint: 'Give your user access to it, then try again'
		});
	});

	it('uses the message of a plain error', () => {
		expect(describeError(new Error('disk is full'))).toEqual({
			message: 'disk is full',
			hint: undefined
		});
	});

	it('drops escape sequences quoted from task text or a model reply', () => {
		expect(
			describeError(new Error('Task "Fix\x1b[2J\x1b]0;pwned\x07 login" failed'))
				.message
		).toBe('Task "Fix login" failed');
	});

	it('drops a leading "Error:" and a trailing period', () => {
		expect(describeError(new Error('Error: Task 9 not found.')).message).toBe(
			'Task 9 not found'
		);
	});

	it('words the same failure the same way whatever code raised it', () => {
		const message = (text: string) => describeError(new Error(text)).message;

		expect(message('Task with ID 9 not found')).toBe('Task 9 not found');
		expect(message('Parent task with ID 9 not found')).toBe('Task 9 not found');
		expect(message('Source task with ID 9 not found')).toBe('Task 9 not found');
		expect(message('Tag "x" does not exist')).toBe('Tag "x" not found');
		expect(message('nope.md not found')).toBe('nope.md not found');
	});

	it('looks past generic wrappers to the cause that says what went wrong', () => {
		const cause = new TaskGraphError(
			'Invalid JSON in /p/tasks.json',
			'JSON_PARSE_ERROR',
			{ userMessage: "tasks.json isn't valid JSON (line 2, column 1)" }
		);
		const wrapper = new TaskGraphError(
			'Failed to get task list',
			'INTERNAL_ERROR',
			{},
			cause
		);

		const { message, hint } = describeError(wrapper);

		expect(message).toBe("tasks.json isn't valid JSON (line 2, column 1)");
		expect(hint).toMatch(/version control/);
	});

	it('suggests listing tasks when a task is missing', () => {
		const error = new TaskGraphError('Task 9 not found', 'TASK_NOT_FOUND');

		expect(describeError(error).hint).toBe(
			'Run `taskgraph list` to see task IDs'
		);
	});

	it('recognizes the not-found wording of plain errors', () => {
		expect(describeError(new Error('Task with ID 9 not found.')).hint).toBe(
			'Run `taskgraph list` to see task IDs'
		);
		expect(
			describeError(new Error('Tasks file not found at path: x')).hint
		).toBeUndefined();
	});

	it("points a missing subtask at its parent's subtasks", () => {
		expect(describeError(new Error('Subtask 3.9 not found')).hint).toBe(
			'Run `taskgraph show 3` to see its subtasks'
		);
	});

	it('suggests listing tags when a tag is missing', () => {
		expect(describeError(new Error('Tag "nope" does not exist')).hint).toBe(
			'Run `taskgraph tags` to see your tags'
		);
	});

	it('suggests listing tags for source, target and duplicate tag errors', () => {
		for (const message of [
			'Source tag "nope" does not exist',
			'Target tag "backup" already exists',
			'Tag "feature-auth" already exists',
			// "task" in a tag name isn't a missing task
			'Tag "task-old" not found',
			'Source tag "task-old" does not exist'
		]) {
			expect(describeError(new Error(message)).hint).toBe(
				'Run `taskgraph tags` to see your tags'
			);
		}
	});

	it('uses a hint attached to the thrown error', () => {
		const error = Object.assign(new Error('Needs confirmation'), {
			hint: 'Pass `--yes`'
		});
		expect(describeError(error).hint).toBe('Pass `--yes`');
		expect(describeError(error, 'Caller wins').hint).toBe('Caller wins');
	});

	it('lets the caller supply the hint', () => {
		expect(describeError(new Error('nope'), 'Try again').hint).toBe(
			'Try again'
		);
	});

	it('reads the sanitized message of objects shaped like TaskGraph errors', () => {
		const error = {
			getSanitizedDetails: () => ({ message: 'Task 7 was not found' })
		};

		expect(describeError(error).message).toBe('Task 7 was not found');
	});
});

describe('formatErrorMessage', () => {
	it('prints the message after a cross mark', () => {
		expect(plain(formatErrorMessage({ message: 'Task 9 not found' }))).toBe(
			'✗ Task 9 not found'
		);
	});

	it('puts the hint on an indented second line without the backticks', () => {
		const text = formatErrorMessage({
			message: 'Task 9 not found',
			hint: 'Run `taskgraph list` to see task IDs'
		});

		expect(plain(text)).toBe(
			'✗ Task 9 not found\n  Run taskgraph list to see task IDs'
		);
	});
});

describe('formatCommanderError', () => {
	it('turns Commander suggestions for commands into a runnable hint', () => {
		const text = formatCommanderError(
			"error: unknown command 'shwo'\n(Did you mean show?)\n"
		);

		expect(plain(text)).toBe(
			"✗ Unknown command 'shwo'\n  Did you mean taskgraph show?"
		);
	});

	it.each([
		['done 1', 'set-status 1 done'],
		['finish 2.1', 'set-status 2.1 done'],
		['claim 1', 'set-status 1 in-progress'],
		['delete 2', 'remove-task 2'],
		['add Fix login', "add-task 'Fix login'"],
		["new it's `x`", "add-task 'it'\\''s x'"],
		['add x $1; touch y; $2 $*', "add-task 'x $1; touch y; $2 $*'"],
		['task add Fix', 'add-task Fix'],
		['task 3', 'show 3'],
		['3.2', 'show 3.2'],
		['#3', 'show 3'],
		['mine', 'list --mine'],
		['lint', 'fix-dependencies --check'],
		['priority 1 high', 'update 1 --priority=high'],
		['link 2', 'depend 2 <needs-id>'],
		['search login page', "list --search 'login page'"],
		['plan prd.md', 'parse-prd prd.md'],
		['close', 'set-status <id> done'],
		['cancel 1', 'set-status 1 cancelled'],
		['hold 2', 'set-status 2 deferred'],
		['log 1 hello there', "note 1 'hello there'"],
		['comment 1', "note 1 '<text>'"],
		['split 3', 'expand 3'],
		['subtask add 1 Write docs', "add-subtask 1 --title='Write docs'"],
		['active', 'list in-progress'],
		['dep add 2 1', 'depend 2 1'],
		['push', 'issues push'],
		['gitlab push', 'issues push'],
		['jira', 'issues status'],
		['import', 'issues import'],
		['import prd.md', 'parse-prd prd.md'],
		['export', 'list --json'],
		['setup', 'init'],
		['login', 'doctor'],
		['version', '--version'],
		['assign octocat 1', 'update 1 --assignee=octocat'],
		['assign octocat 1 now', 'update 1 --assignee=octocat'],
		['assign 1 octocat', 'update 1 --assignee=octocat']
	])('names the command for the guess `%s`', (typed, command) => {
		const args = typed.split(' ');
		expect(
			describeCommanderError(
				`error: unknown command '${args[0]}'\n(Did you mean init?)`,
				undefined,
				args
			).hint
		).toBe(`Try \`taskgraph ${command}\``);
	});

	it.each([
		[
			'undo',
			undefined,
			"unknown command 'undo'",
			'There is no undo; `git diff .taskgraph` shows what you changed'
		],
		[
			'mcp',
			undefined,
			"unknown command 'mcp'",
			'The MCP server was removed in 0.65.0; `taskgraph doctor` finds an old entry'
		],
		[
			'--done',
			'list',
			"unknown option '--done'",
			'Did you mean `taskgraph list done`?'
		]
	])('says what to do instead of `%s`', (word, commandPath, reason, hint) => {
		expect(
			describeCommanderError(
				`error: ${reason}\n(Did you mean --mine?)`,
				commandPath,
				[word]
			).hint
		).toBe(hint);
	});

	it.each(['--parallel', '--merge', '--container', '--container-image'])(
		'says loop %s was removed and what does its work now',
		(flag) => {
			expect(
				describeCommanderError(`error: unknown option '${flag}'`, 'loop')
			).toEqual({
				message: `loop ${flag} was removed`,
				hint: 'To build ready tasks side by side, run `/taskgraph:build` in Claude Code'
			});
			expect(
				describeCommanderError(`error: unknown option '${flag}'`, 'list')
					.message
			).toBe(`Unknown option '${flag}'`);
		}
	);

	it.each([
		['movee', 'one of move, note', 'Did you mean `taskgraph move`?'],
		['xit', 'init', DAILY_COMMANDS_HINT],
		['satus', 'status', 'Did you mean `taskgraph status`?'],
		['grab', 'graph', DAILY_COMMANDS_HINT],
		['ship', 'show', DAILY_COMMANDS_HINT],
		['logout', 'loop', DAILY_COMMANDS_HINT],
		['upload', 'upgrade', DAILY_COMMANDS_HINT],
		['delete-task', 'delete-tag', DAILY_COMMANDS_HINT],
		['add-tags', 'add-tag', DAILY_COMMANDS_HINT]
	])('keeps only likely spelling suggestions for %s', (word, offered, hint) => {
		expect(
			describeCommanderError(
				`error: unknown command '${word}'\n(Did you mean ${offered}?)`,
				undefined,
				[word]
			).hint
		).toBe(hint);
	});

	it.each([
		[
			'start',
			'Try taskgraph set-status 3 in-progress, or taskgraph loop -n 1 --id 3 to have Claude do it'
		],
		['autopilot', 'Run taskgraph loop -n 1 --id 3 --prompt tdd instead']
	])('says `%s <id>` was removed and points on', (name, replacement) => {
		const text = formatCommanderError(
			`error: unknown command '${name}'\n(Did you mean status?)`,
			undefined,
			[name, '3']
		);

		expect(plain(text)).toBe(
			`✗ Command '${name}' was removed\n  ${replacement}`
		);
	});

	it('strips escape sequences from the echoed ID of a removed command', () => {
		const text = formatCommanderError(
			"error: unknown command 'start'",
			undefined,
			['start', '3\x1b]0;pwned\x07\x1b[2J']
		);

		expect(text).not.toContain('\x1b]0');
		expect(plain(text)).toBe(
			"✗ Command 'start' was removed\n  Try taskgraph set-status 3 in-progress, or taskgraph loop -n 1 --id 3 to have Claude do it"
		);
	});

	it('uses a placeholder when a removed command has no ID', () => {
		expect(
			plain(
				formatCommanderError("error: unknown command 'start'", undefined, [
					'start'
				])
			)
		).toBe(
			"✗ Command 'start' was removed\n  Try taskgraph set-status <id> in-progress, or taskgraph loop -n 1 --id <id> to have Claude do it"
		);
	});

	it.each([
		[['start', '--id', '3'], '3'],
		[['start', '-i', '3'], '3'],
		[['start', '--id=3'], '3'],
		[['start', '-v', '3'], '<id>'],
		[['start', '--id'], '<id>']
	])('takes the ID of a removed command from %j', (args, id) => {
		expect(
			plain(
				formatCommanderError("error: unknown command 'start'", undefined, args)
			)
		).toBe(
			`✗ Command 'start' was removed\n  Try taskgraph set-status ${id} in-progress, or taskgraph loop -n 1 --id ${id} to have Claude do it`
		);
	});

	it('keeps the nearest-name hint for other unknown commands', () => {
		expect(
			plain(
				formatCommanderError(
					"error: unknown command 'shwo'\n(Did you mean show?)",
					undefined,
					['shwo', '3']
				)
			)
		).toBe("✗ Unknown command 'shwo'\n  Did you mean taskgraph show?");
	});

	it('points to the command list when there is no suggestion', () => {
		expect(plain(formatCommanderError("error: unknown command 'zzz'"))).toBe(
			"✗ Unknown command 'zzz'\n  Every day: next, list, show 3, set-status 3 done, add-task '<title>'\n  Run taskgraph --help to see all commands"
		);
	});

	it("points to the subcommand's help for option errors", () => {
		const text = formatCommanderError(
			"error: option '-s, --status <status>' argument missing",
			'list'
		);

		expect(plain(text)).toBe(
			'✗ --status needs a value\n  Run taskgraph list --help to see its options'
		);
	});

	it('names the long form for a short flag that meant something else (#1155)', () => {
		const text = formatCommanderError("error: unknown option '-f'", 'expand');

		expect(plain(text)).toBe(
			"✗ Unknown option '-f'\n  -f means --format; write --force in full"
		);
	});

	it('names --tree when research gets -t with no value, not when --tag does', () => {
		const missing = "error: option '-t, --tag <tag>' argument missing";
		const argv = process.argv;
		try {
			process.argv = ['node', 'taskgraph', 'research', 'q', '-t'];
			expect(plain(formatCommanderError(missing, 'research'))).toBe(
				'✗ --tag needs a value\n  -t means --tag; write --tree in full'
			);

			process.argv = ['node', 'taskgraph', 'research', 'q', '--tag'];
			expect(plain(formatCommanderError(missing, 'research'))).toContain(
				'taskgraph research --help'
			);

			// -t took `--save` as its value and left out.md over
			process.argv = [
				'node',
				'taskgraph',
				'research',
				'q',
				'-t',
				'--save',
				'out.md'
			];
			expect(
				plain(
					formatCommanderError(
						"error: too many arguments for 'research'. Expected 1 argument but got 2.",
						'research'
					)
				)
			).toContain('-t means --tag; write --tree in full');
		} finally {
			process.argv = argv;
		}
	});
});

describe('printError and displayError', () => {
	let output: string[];

	beforeEach(() => {
		output = [];
		vi.spyOn(console, 'error').mockImplementation((line?: unknown) => {
			output.push(String(line));
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('writes to stderr with no blank line before the mark (#881)', () => {
		printError('Tag "x" not found', 'Run `taskgraph tags` to see your tags');
		displayError(new Error('boom'), { skipExit: true });

		expect(plain(output.join('\n'))).toBe(
			'✗ Tag "x" not found\n  Run taskgraph tags to see your tags\n✗ boom'
		);
	});

	it('shows the stack only when asked', () => {
		const error = new Error('boom');

		displayError(error, { skipExit: true });
		expect(output.join('\n')).not.toContain('Stack trace');

		output.length = 0;
		displayError(error, { skipExit: true, forceStack: true });
		expect(output.join('\n')).toContain('Stack trace');
	});

	it('exits with code 1 unless told to skip', () => {
		const exit = vi
			.spyOn(process, 'exit')
			.mockImplementation((() => undefined) as never);

		displayError(new Error('fatal'));

		expect(exit).toHaveBeenCalledWith(1);
	});
});

describe('aiErrorHint', () => {
	it.each([
		['Claude Code not found; TaskGraph runs its AI commands', /npm install -g/],
		['Claude Code 2.1.0 is too old; TaskGraph needs', /claude update/],
		["Claude Code isn't signed in", /claude auth login/],
		['Something else', undefined]
	])('%s', (message, hint) => {
		const found = aiErrorHint(new Error(message));
		if (hint) expect(found).toMatch(hint);
		else expect(found).toBeUndefined();
	});
});
