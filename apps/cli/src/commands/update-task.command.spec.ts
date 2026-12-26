/**
 * @fileoverview Unit tests for `update` and its hidden alias `update-task`: what they hand
 * tm-core, what they print, and their exit codes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tm/core', async (importOriginal) => ({
	...(await importOriginal<typeof import('@tm/core')>()),
	createTmCore: vi.fn()
}));

vi.mock('../utils/project-root.js', () => ({
	getProjectRoot: () => '/test/project'
}));

vi.mock('../utils/display-helpers.js', () => ({
	displayCommandHeader: () => false
}));

// The question needs a terminal; `ask` is the prompt module it is asked on
vi.mock('inquirer', () => {
	const ask = vi.fn();
	return { default: { createPromptModule: () => ask, ask } };
});

import { createTmCore } from '@tm/core';
import inquirer from 'inquirer';
import { UpdateCommand, UpdateTaskCommand } from './update-task.command.js';

/** tm-core's update result; `tasks.updateTask` wraps it as `update` */
const updateWithPrompt = vi.fn();
const updateOne = vi.fn(async (input: unknown, hooks: unknown) => ({
	update: await updateWithPrompt(input, hooks)
}));
const updateFrom = vi.fn();
/** tm-core setting fields without an AI call */
const editOnly = (edited: object) =>
	updateOne.mockImplementationOnce(async (_input, hooks: any) => {
		hooks.onEdited(edited);
		return { edited } as any;
	});
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

const task = { id: '3', title: 'Store \x1b[31msessions', subtasks: [] };
const usage = {
	modelUsed: 'sonnet',
	inputTokens: 10,
	outputTokens: 5,
	totalTokens: 15
};

describe('update-task and update', () => {
	let out: string[];
	let err: string[];

	beforeEach(() => {
		vi.clearAllMocks();
		process.exitCode = undefined;
		out = [];
		err = [];
		vi.spyOn(console, 'log').mockImplementation((...a) => {
			out.push(strip(a.join(' ')));
		});
		vi.spyOn(console, 'error').mockImplementation((...a) => {
			err.push(strip(a.join(' ')));
		});
		vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
			throw new Error(`exit ${code}`);
		}) as never);
		vi.mocked(createTmCore).mockResolvedValue({
			tasks: { updateTask: updateOne, updateFrom },
			config: { getActiveTag: () => 'master' }
		} as any);
		updateWithPrompt.mockResolvedValue({
			task,
			tag: 'master',
			telemetryData: usage,
			tagInfo: null
		});
		updateFrom.mockResolvedValue({
			tag: 'master',
			sentCount: 2,
			updatedTasks: [task, { id: '4', title: 'Write docs' }],
			telemetryData: usage,
			tagInfo: null
		});
	});

	const updateTask = (...args: string[]) =>
		new UpdateTaskCommand().parseAsync(args, { from: 'user' });
	const update = (...args: string[]) =>
		new UpdateCommand().parseAsync(args, { from: 'user' });

	it('update-task --assignee assigns without a prompt or the AI', async () => {
		editOnly({ ...task, assignee: 'octocat' });

		await updateTask('3', '--assignee', '@OctoCat');

		expect(updateOne).toHaveBeenCalledWith(
			expect.objectContaining({ id: '3', assignee: '@OctoCat', tag: 'master' }),
			expect.anything()
		);
		expect(out).toEqual(['✓ Assigned task 3 to octocat  Store sessions']);
	});

	it('update --title and --priority set them without a prompt or the AI (#1187)', async () => {
		editOnly({ ...task, title: 'Check headings', priority: 'high' });

		await update('3', '--title', 'Check headings', '--priority', 'high');

		expect(updateOne).toHaveBeenCalledWith(
			expect.objectContaining({
				id: '3',
				title: 'Check headings',
				priority: 'high',
				assignee: undefined,
				prompt: undefined
			}),
			expect.anything()
		);
		expect(out).toEqual([
			'✓ Updated task 3: renamed, high priority  Check headings'
		]);
	});

	it('update --test-strategy sets it without a prompt or the AI (#1193)', async () => {
		editOnly({ ...task, testStrategy: 'Open a failing PR' });

		await update('3', '--test-strategy', 'Open a failing PR');

		expect(updateOne).toHaveBeenCalledWith(
			expect.objectContaining({
				id: '3',
				testStrategy: 'Open a failing PR',
				prompt: undefined
			}),
			expect.anything()
		);
		expect(out).toEqual(['✓ Set the test strategy of task 3  Store sessions']);
	});

	it('update --priority alone prints one line', async () => {
		editOnly({ ...task, priority: 'low' });

		await update('3', '--priority=LOW');

		expect(out).toEqual(['✓ Set task 3 to low priority  Store sessions']);
	});

	it('update-task hands tm-core the task and prompt, then confirms the rewrite', async () => {
		await updateTask('--id=3', '--prompt=Use SQLite', '--research');

		expect(updateWithPrompt).toHaveBeenCalledWith(
			{
				id: '3',
				prompt: 'Use SQLite',
				research: true,
				append: undefined,
				tag: 'master',
				outputType: 'cli'
			},
			expect.any(Object)
		);
		const printed = out.join('\n');
		expect(printed).toContain('✓ Updated task 3  Store sessions');
		expect(printed).toContain('Run taskgraph show 3 to see what changed');
		expect(printed).toContain('15 tokens');
		expect(printed).not.toContain('\x1b[31m');
	});

	it('update-task takes the ID and prompt words as arguments', async () => {
		await updateTask('3', 'use', 'sqlite', '--tag=feature');

		expect(updateWithPrompt.mock.calls[0][0]).toMatchObject({
			id: '3',
			prompt: 'use sqlite',
			tag: 'feature'
		});
	});

	it('update-task --append shows the notes it added', async () => {
		updateWithPrompt.mockResolvedValue({
			task,
			tag: 'master',
			appended: 'Keep the alias table.',
			telemetryData: null,
			tagInfo: null
		});

		await updateTask('--id=3', '--prompt=Note it', '--append');

		expect(out.join('\n')).toContain('✓ Added notes to task 3  Store sessions');
		expect(out.join('\n')).toContain('Keep the alias table.');
	});

	it('update-task on a done task exits 1 with the fix', async () => {
		updateWithPrompt.mockResolvedValue({
			task,
			tag: 'master',
			skipped: 'done',
			telemetryData: null,
			tagInfo: null
		});

		await updateTask('--id=3', '--prompt=x');

		expect(process.exitCode).toBe(1);
		expect(err.join('\n')).toContain(
			"✗ Task 3 is done, so it can't be updated"
		);
		expect(err.join('\n')).toContain('taskgraph set-status 3 pending');
	});

	it.each([
		[[] as string[], 'Missing task ID'],
		[['--id=3'], 'Missing prompt']
	])('update-task %o exits 1 before tm-core', async (args, message) => {
		await expect(updateTask(...args)).rejects.toThrow('exit 1');

		expect(err.join('\n')).toContain(message);
		expect(createTmCore).not.toHaveBeenCalled();
	});

	it('update-task prints a tm-core error once and exits 1', async () => {
		updateWithPrompt.mockRejectedValue(new Error('Task 9 not found'));

		await expect(updateTask('--id=9', '--prompt=x')).rejects.toThrow('exit 1');

		expect(err.filter((l) => l.includes('Task 9 not found'))).toHaveLength(1);
	});

	it('update hands tm-core the start ID and lists the tasks it changed', async () => {
		await update('--from=3', '--prompt=Use TypeScript');

		expect(updateFrom).toHaveBeenCalledWith(
			{
				from: '3',
				prompt: 'Use TypeScript',
				research: undefined,
				tag: 'master',
				outputType: 'cli'
			},
			expect.any(Object)
		);
		const printed = out.join('\n');
		expect(printed).toContain('✓ Updated 2 tasks');
		expect(printed).toContain('  3  Store sessions');
		expect(printed).toContain('  4  Write docs');
	});

	it('update exits 1 when the AI returned none of the tasks it was sent', async () => {
		updateFrom.mockResolvedValue({
			tag: 'master',
			sentCount: 2,
			updatedTasks: [],
			telemetryData: usage,
			tagInfo: null
		});

		await update('--from=3', '--prompt=x');

		expect(out.join('\n')).toContain('No tasks changed');
		expect(process.exitCode).toBe(1);
	});

	it('update says when there is nothing to update', async () => {
		updateFrom.mockResolvedValue({
			tag: 'master',
			sentCount: 0,
			updatedTasks: [],
			telemetryData: null,
			tagInfo: null
		});

		await update('--from=9', '--prompt=x');

		expect(out.join('\n')).toContain(
			'No tasks to update: none from 9 on are unfinished'
		);
		expect(process.exitCode).toBeUndefined();
	});

	it('help shows update 3 and update --id=3 as the same', () => {
		let help = '';
		new UpdateCommand()
			.configureOutput({
				writeOut: (text) => {
					help += text;
				}
			})
			.outputHelp();
		help = help.replace(/\x1b\[[0-9;]*m/g, '');

		expect(help).toContain('same as --id');
		expect(help).toContain('The same as the [id] argument');
		expect(help).toContain("$ taskgraph update 3 --prompt='what changed'");
		expect(help).toContain("$ taskgraph update --id=3 --prompt='what changed'");
	});

	it('update <id> rewrites one task, as update-task did (#882)', async () => {
		await update('3', 'add', 'rate', 'limits');

		expect(updateWithPrompt).toHaveBeenCalledWith(
			expect.objectContaining({ id: '3', prompt: 'add rate limits' }),
			expect.anything()
		);
		expect(updateFrom).not.toHaveBeenCalled();
	});

	it('update --id and --assignee work on one task', async () => {
		editOnly({ ...task, assignee: 'octocat' });

		await update('--id=3', '--assignee=octocat');

		expect(updateOne).toHaveBeenCalledWith(
			expect.objectContaining({
				id: '3',
				assignee: 'octocat',
				prompt: undefined
			}),
			expect.anything()
		);
	});

	it.each([
		['update', update],
		['update-task', updateTask]
	])('%s accepts the same ID as an argument and --id', async (_name, run) => {
		await run('3', '--id=3', '--prompt=Use SQLite');

		expect(updateWithPrompt).toHaveBeenCalledWith(
			expect.objectContaining({ id: '3', prompt: 'Use SQLite' }),
			expect.anything()
		);
	});

	it.each([
		['update', update],
		['update-task', updateTask]
	])('%s exits 1 when the argument and --id differ', async (_name, run) => {
		await expect(run('3', '--id=4', '--prompt=x')).rejects.toThrow('exit 1');

		expect(err.join('\n')).toContain('Give the ID once: "3" or --id=4');
		expect(createTmCore).not.toHaveBeenCalled();
	});

	it.each([
		['update', update],
		['update-task', updateTask]
	])('%s --id takes every argument as the prompt', async (_name, run) => {
		await run('--id=3', 'add', 'rate', 'limits');

		expect(updateWithPrompt).toHaveBeenCalledWith(
			expect.objectContaining({ id: '3', prompt: 'add rate limits' }),
			expect.anything()
		);
	});

	it.each([
		['update', update],
		['update-task', updateTask]
	])('%s refuses prompt words and --prompt together', async (_name, run) => {
		await expect(run('3', 'add', 'limits', '--prompt=other')).rejects.toThrow(
			'exit 1'
		);

		expect(err.join('\n')).toContain('words or --prompt, not both');
		expect(createTmCore).not.toHaveBeenCalled();
	});

	describe('update without an ID or --from (#1284)', () => {
		const ask = (inquirer as unknown as { ask: ReturnType<typeof vi.fn> }).ask;
		const tty = [process.stdin.isTTY, process.stdout.isTTY];
		const setTTY = (on: boolean) => {
			process.stdin.isTTY = on;
			process.stdout.isTTY = on;
		};

		beforeEach(() => {
			setTTY(true);
			// tm-core asks before it calls the AI
			updateFrom.mockImplementation(async (_input, hooks) => {
				const tasks = [task, { id: '4', title: 'Write docs' }];
				const yes = await hooks.confirm(tasks);
				return {
					tag: 'master',
					sentCount: yes ? 2 : 0,
					...(!yes && { cancelled: true }),
					updatedTasks: yes ? tasks : [],
					telemetryData: null,
					tagInfo: null
				};
			});
		});

		afterEach(() => {
			[process.stdin.isTTY, process.stdout.isTTY] = tty;
		});

		it('names the tasks it would rewrite, asks, and updates on yes', async () => {
			ask.mockResolvedValue({ yes: true });

			await update('--prompt=x');

			expect(out.slice(0, 1)).toEqual(['  3  Store sessions\n  4  Write docs']);
			expect(ask.mock.calls[0][0][0]).toMatchObject({
				message: 'Rewrite these 2 unfinished tasks with the AI?',
				default: false
			});
			expect(updateFrom.mock.calls[0][0]).toMatchObject({ from: '1' });
			expect(out.join('\n')).toContain('✓ Updated 2 tasks');
		});

		it('prints only that it was cancelled on no', async () => {
			ask.mockResolvedValue({ yes: false });

			await update('--prompt=x');

			expect(out.slice(1)).toEqual(['Cancelled; no tasks changed']);
			expect(process.exitCode).toBeUndefined();
		});

		it('without a terminal, stops and names update <id> and --from', async () => {
			setTTY(false);

			await expect(update('--prompt=x')).rejects.toThrow('exit 1');

			expect(err.join('\n')).toContain('taskgraph update <id>');
			expect(err.join('\n')).toContain('--from <id>');
			expect(createTmCore).not.toHaveBeenCalled();
		});

		it('an explicit --from never asks', async () => {
			updateFrom.mockResolvedValue({
				tag: 'master',
				sentCount: 1,
				updatedTasks: [task],
				telemetryData: null,
				tagInfo: null
			});

			await update('--from=1', '--prompt=x');

			expect(updateFrom.mock.calls[0][1].confirm).toBeUndefined();
		});
	});

	it.each([
		[['3', '--from=3', '--prompt=x'], 'Give a task ID or --from, not both'],
		[['--from=3', '--append', '--prompt=x'], '--append works on one task'],
		[['--from=3', '--title=x', '--prompt=x'], '--title works on one task'],
		[
			['--from=3', '--test-strategy=x', '--prompt=x'],
			'--test-strategy works on one task'
		],
		[['--from=3'], 'Missing prompt']
	])('update %o exits 1 before tm-core', async (args, message) => {
		await expect(update(...args)).rejects.toThrow('exit 1');

		expect(err.join('\n')).toContain(message);
		expect(createTmCore).not.toHaveBeenCalled();
	});
});
