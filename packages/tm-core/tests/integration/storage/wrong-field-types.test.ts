/**
 * @fileoverview A hand edit or an import can leave a title, dependencies or
 * subtasks holding the wrong type. Reading such a tag has to say which task
 * and field, not pass on a TypeError, and `doctor` has to report it.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkDataFiles } from '../../../src/modules/setup/doctor-data.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { TaskEntity } from '../../../src/modules/tasks/entities/task.entity.js';
import { createTmCore } from '../../../src/tm-core.js';

const task = (fields: Record<string, unknown>) => ({
	id: 1,
	title: 'A',
	description: 'd',
	status: 'pending',
	priority: 'medium',
	dependencies: [],
	subtasks: [],
	...fields
});

describe('a task field of the wrong type', () => {
	let root: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wrong-type-'));
		fs.mkdirSync(path.join(root, '.taskgraph/tasks'), { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	const write = (fields: Record<string, unknown>) =>
		fs.writeFileSync(
			path.join(root, '.taskgraph/tasks/tasks.json'),
			JSON.stringify({ master: { tasks: [task(fields)] } })
		);

	it.each([
		[{ title: true }, "Task 1 has a title that isn't text"],
		[{ dependencies: 5 }, "Task 1 has dependencies that aren't a list"],
		[{ subtasks: 'x' }, "Task 1 has subtasks that aren't a list"]
	])('is named by doctor and by readers: %j', (fields, message) => {
		write(fields);

		const findings = checkDataFiles(root).tasks?.findings;

		expect(findings).toEqual([expect.objectContaining({ message })]);
		expect(() => TaskEntity.fromArray([task(fields) as never])).toThrow(
			message
		);
	});

	it.each([
		[
			{ subtasks: 5 },
			"task 1 of 1 in this tag has subtasks that aren't a list"
		],
		[
			{ subtasks: [null] },
			"task 1 of 1 in this tag has an ID that isn't a number"
		]
	])('is named when the tag fails to load: %j', async (fields, message) => {
		write(fields);

		await expect(new FileStorage(root).loadTasks('master')).rejects.toThrow(
			message
		);
	});

	it('is named when one task is read, as `show` does', async () => {
		write({ dependencies: 5 });
		const core = await createTmCore({ projectPath: root });

		await expect(core.tasks.get('1')).rejects.toThrow(
			"Task 1 has dependencies that aren't a list"
		);
	});

	const file = () =>
		fs.readFileSync(path.join(root, '.taskgraph/tasks/tasks.json'), 'utf8');
	const badSubtask = {
		subtasks: [{ id: 2, title: 's', status: 'pending', dependencies: 5 }]
	};
	const badSubtaskMessage = "Subtask 1.2 has dependencies that aren't a list";

	it('is named by a write that trips on it, which saves nothing', async () => {
		write({ dependencies: 5 });
		const before = file();
		const core = await createTmCore({ projectPath: root });
		const message = "Task 1 has dependencies that aren't a list";

		await expect(core.tasks.addNote('1', 'hi')).rejects.toThrow(message);
		await expect(core.tasks.validateDependencies()).rejects.toThrow(message);
		await expect(
			new FileStorage(root).mutateTags(() => ({
				changed: ['master'],
				result: null
			}))
		).rejects.toThrow(message);
		expect(file()).toBe(before);
	});

	it("names a subtask's bad dependencies, before a done is saved", async () => {
		write(badSubtask);
		const before = file();
		const core = await createTmCore({ projectPath: root });

		for (const read of [
			() => core.tasks.getNext(),
			() => core.tasks.get('1.2'),
			() => core.tasks.explainBlockers('1'),
			() => core.tasks.updateStatuses(['1'], 'done')
		]) {
			await expect(read()).rejects.toThrow(badSubtaskMessage);
		}
		expect(checkDataFiles(root).tasks?.findings).toEqual([
			expect.objectContaining({ kind: 'bad-field', message: badSubtaskMessage })
		]);
		expect(file()).toBe(before);
	});

	it('lets the task that holds it be removed', async () => {
		write({ dependencies: 5 });
		const core = await createTmCore({ projectPath: root });

		expect((await core.tasks.previewTaskRemoval('1')).found).toHaveLength(1);
		await core.tasks.removeTasks('1');

		expect(checkDataFiles(root).tasks?.findings).toEqual([]);
	});

	it('leaves the commands that never read it working', async () => {
		write(badSubtask);
		const core = await createTmCore({ projectPath: root });

		expect((await core.tasks.list()).tasks).toHaveLength(1);
		await core.tasks.removeTasks('1.2');

		expect(checkDataFiles(root).tasks?.findings).toEqual([]);
	});

	it.each([
		[5, '5'],
		[undefined, 'Subtask 2']
	])('reads a subtask whose title is %j as %j', async (title, shown) => {
		write({ subtasks: [{ id: 2, title, status: 'pending' }] });
		const core = await createTmCore({ projectPath: root });

		expect((await core.tasks.get('1')).task).toMatchObject({
			subtasks: [{ title: shown }]
		});
		expect((await core.tasks.get('1.2')).task?.title).toBe(shown);
		expect((await core.tasks.addNote('1.2', 'hi')).title).toBe(
			String(title ?? '')
		);
	});
});
