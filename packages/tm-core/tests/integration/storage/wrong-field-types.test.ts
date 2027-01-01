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
});
