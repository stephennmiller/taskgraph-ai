/**
 * @fileoverview tasks.updateTask against a real tasks.json: title, priority,
 * test strategy and assignee set without the AI (#1187, #1193), checked
 * before anything is saved, then the AI rewrite when there is a prompt.
 * Only the AI call is mocked.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiService } from '../../../src/modules/ai/ai-service.js';
import { type TmCore, createTmCore } from '../../../src/tm-core.js';
import { fromAi, reply, stored } from './update-task.fixture.js';

let projectDir: string;
let tasksPath: string;
let tmCore: TmCore;
let generateObject: ReturnType<typeof vi.spyOn>;

const saved = () =>
	JSON.parse(fs.readFileSync(tasksPath, 'utf8')).master.tasks[0];
const write = (...tasks: unknown[]) =>
	fs.writeFileSync(
		tasksPath,
		JSON.stringify({ master: { tasks, metadata: {} } })
	);

beforeEach(async () => {
	projectDir = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), 'tm-update-task-fields-'))
	);
	const tgDir = path.join(projectDir, '.taskgraph');
	fs.mkdirSync(path.join(tgDir, 'tasks'), { recursive: true });
	fs.writeFileSync(
		path.join(tgDir, 'config.json'),
		JSON.stringify({ models: {}, global: {} })
	);
	tasksPath = path.join(tgDir, 'tasks', 'tasks.json');
	write(stored());
	generateObject = vi
		.spyOn(AiService.prototype, 'generateObject')
		.mockResolvedValue(reply({ task: fromAi() }) as any);
	tmCore = await createTmCore({ projectPath: projectDir });
});

afterEach(async () => {
	vi.restoreAllMocks();
	await tmCore?.close();
	fs.rmSync(projectDir, { recursive: true, force: true });
});

describe('tasks.updateTask', () => {
	it('assigns without an AI call when only an assignee is given', async () => {
		const onEdited = vi.fn();

		const result = await tmCore.tasks.updateTask(
			{ id: '1', assignee: '@OctoCat' },
			{ onEdited }
		);

		expect(result.update).toBeUndefined();
		expect(result.edited?.assignee).toBe('octocat');
		expect(onEdited).toHaveBeenCalledWith(result.edited);
		expect(saved().assignee).toBe('octocat');
		expect(generateObject).not.toHaveBeenCalled();
	});

	it('sets the title and priority without an AI call (#1187)', async () => {
		const result = await tmCore.tasks.updateTask({
			id: '1',
			title: '  Check heading levels  ',
			priority: 'HIGH',
			assignee: 'octocat'
		});

		expect(result.update).toBeUndefined();
		expect(saved()).toMatchObject({
			title: 'Check heading levels',
			priority: 'high',
			assignee: 'octocat',
			description: 'Original description'
		});
		expect(generateObject).not.toHaveBeenCalled();
	});

	it('sets the test strategy without an AI call (#1193)', async () => {
		await tmCore.tasks.updateTask({
			id: '1',
			testStrategy: '  Open a PR with a failing test; the check fails  '
		});

		expect(saved()).toMatchObject({
			testStrategy: 'Open a PR with a failing test; the check fails',
			title: 'Original Task'
		});
		expect(generateObject).not.toHaveBeenCalled();
	});

	it("sets a subtask's title and priority", async () => {
		write(stored({ subtasks: [{ id: '1', title: 'S1', status: 'pending' }] }));

		await tmCore.tasks.updateTask({
			id: '1.1',
			title: 'Parse headings',
			priority: 'low'
		});

		expect(saved().subtasks[0]).toMatchObject({
			title: 'Parse headings',
			priority: 'low'
		});
	});

	it.each([
		[{ title: '   ' }, "title can't be empty"],
		[{ testStrategy: ' ' }, "test strategy can't be empty"],
		[{ priority: 'urgent' }, '"urgent" isn\'t a priority'],
		[{ title: 'Fine', priority: 'urgent' }, "isn't a priority"]
	])(
		'refuses %o before saving anything or calling the AI',
		async (fields, message) => {
			await expect(
				tmCore.tasks.updateTask({ id: '1', prompt: 'Rewrite it', ...fields })
			).rejects.toMatchObject({
				code: 'INVALID_INPUT',
				message: expect.stringContaining(message)
			});

			expect(saved()).toMatchObject({
				title: 'Original Task',
				priority: 'low'
			});
			expect(generateObject).not.toHaveBeenCalled();
		}
	);

	it('saves the title first, so the AI rewrite starts from it', async () => {
		await tmCore.tasks.updateTask({
			id: '1',
			prompt: 'Rewrite it',
			title: 'Check heading levels'
		});

		const sent = JSON.stringify(vi.mocked(generateObject).mock.calls[0]);
		expect(sent).toContain('Check heading levels');
	});

	it('assigns first, then rewrites with the AI', async () => {
		const result = await tmCore.tasks.updateTask({
			id: '1',
			prompt: 'Rewrite it',
			assignee: 'octocat'
		});

		expect(result.update?.task.title).toBe('Updated Task');
		expect(saved()).toMatchObject({
			title: 'Updated Task',
			assignee: 'octocat'
		});
	});

	it('fails on a bad login before the AI call', async () => {
		await expect(
			tmCore.tasks.updateTask({
				id: '1',
				prompt: 'Rewrite it',
				assignee: 'not a login'
			})
		).rejects.toThrow();

		expect(generateObject).not.toHaveBeenCalled();
	});

	it('refuses a subtask ID with a prompt before assigning it', async () => {
		write(stored({ subtasks: [{ id: '1', title: 'S1', status: 'pending' }] }));

		await expect(
			tmCore.tasks.updateTask({
				id: '1.1',
				prompt: 'Rewrite it',
				assignee: 'octocat'
			})
		).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

		expect(saved().subtasks[0].assignee).toBeUndefined();
	});

	it('refuses when there is nothing to update', async () => {
		await expect(
			tmCore.tasks.updateTask({ id: '1', prompt: '  ' })
		).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
	});
});
