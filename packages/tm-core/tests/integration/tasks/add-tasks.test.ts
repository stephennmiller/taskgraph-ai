/**
 * @fileoverview tasks.addMany against a real tasks.json: IDs, dependencies
 * within the list and on saved tasks, and that a mistake adds nothing.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';

describe('tasks.addMany', () => {
	let projectDir: string;
	let tasksPath: string;
	let tmCore: TmCore;

	const read = () => fs.readFileSync(tasksPath, 'utf8');
	const addMany = (list: unknown, tag?: string) =>
		tmCore.tasks.addMany(JSON.stringify(list), { tag });

	beforeEach(async () => {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-add-tasks-'));
		const tgDir = path.join(projectDir, '.taskgraph');
		fs.mkdirSync(path.join(tgDir, 'tasks'), { recursive: true });
		fs.writeFileSync(
			path.join(tgDir, 'config.json'),
			JSON.stringify({ models: {}, global: { defaultPriority: 'low' } })
		);
		tasksPath = path.join(tgDir, 'tasks', 'tasks.json');
		const saved = (id: string, subtasks: unknown[] = []) => ({
			id,
			title: `Task ${id}`,
			description: '',
			status: 'pending',
			dependencies: [],
			priority: 'medium',
			subtasks
		});
		fs.writeFileSync(
			tasksPath,
			JSON.stringify({
				master: {
					tasks: [
						saved('1'),
						saved('2', [
							{ id: 1, title: 'Sub', status: 'pending', dependencies: [] }
						])
					],
					// Task 6 was removed, so its ID is never used again
					metadata: { highestId: 6 }
				}
			})
		);
		tmCore = await createTmCore({ projectPath: projectDir });
	});

	afterEach(async () => {
		await tmCore.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('saves every task, turning list ids into the IDs the tasks get', async () => {
		const result = await addMany({
			tasks: [
				{ title: 'Page', dependencies: ['api', '2.1', 1], priority: 'HIGH' },
				{
					id: 'api',
					title: ' API ',
					description: 'POST /login',
					acceptanceCriteria: ['Returns 401']
				}
			]
		});

		expect(result.tag).toBe('master');
		const tasks = JSON.parse(read()).master.tasks.slice(2);
		expect(tasks).toMatchObject([
			{
				id: '7',
				title: 'Page',
				dependencies: ['8', '2.1', '1'],
				priority: 'high',
				status: 'pending'
			},
			{
				id: '8',
				title: 'API',
				description: 'POST /login',
				priority: 'low',
				acceptanceCriteria: [{ text: 'Returns 401', checked: false }]
			}
		]);
		expect(tasks[0].createdAt).toEqual(expect.any(String));
	});

	it('takes the array alone', async () => {
		const result = await addMany([{ title: 'One' }]);

		expect(result.tasks.map((t) => String(t.id))).toEqual(['7']);
	});

	it.each([
		[
			'a field it does not know',
			[{ title: 'A', depends_on: [1] }],
			/Task 1 in the list.*depends_on/
		],
		[
			'a missing title',
			[{ title: 'A' }, { description: 'x' }],
			/Task 2 in the list, title/
		],
		['no tasks', { tasks: [] }, /"tasks" array/],
		['null', null, /"tasks" array/],
		[
			'a dependency that is nowhere',
			[{ title: 'A', dependencies: ['b'] }],
			/"A" depends on b, which isn't in the list or in tag 'master'/
		],
		[
			'a missing dependency that equals an ID a new task gets',
			[
				{ id: 'a', title: 'A' },
				{ title: 'B', dependencies: [7] }
			],
			/"B" depends on 7, which isn't in the list/
		],
		[
			'a subtask ID written as a number',
			[{ title: 'A', dependencies: [2.1] }],
			/Task 1 in the list, dependencies.0: Use a whole number or text/
		],
		[
			'a field it does not know beside tasks',
			{ tag: 'feature', tasks: [{ title: 'A' }] },
			/Unrecognized key: "tag"/
		],
		[
			'a dependency that names both',
			[
				{ id: 1, title: 'A' },
				{ title: 'B', dependencies: [1] }
			],
			/"B" depends on 1, which is both/
		],
		[
			'two tasks with one id',
			[
				{ id: 'a', title: 'A' },
				{ id: 'a', title: 'B' }
			],
			/Two tasks in the list have the id "a"/
		],
		[
			'tasks that wait on each other',
			[
				{ id: 'a', title: 'A', dependencies: ['b'] },
				{ id: 'b', title: 'B', dependencies: ['a'] }
			],
			/wait on each other: "A", "B"/
		],
		[
			'a task that waits on itself',
			[{ id: 'a', title: 'A', dependencies: ['a'] }],
			/"A" depends on itself/
		],
		[
			'an unknown priority',
			[{ title: 'A', priority: 'urgent' }],
			/"urgent" isn't a priority/
		]
	])('refuses %s and adds nothing', async (_case, list, message) => {
		const before = read();

		await expect(addMany(list)).rejects.toThrow(message);

		expect(read()).toBe(before);
	});

	it('refuses text that is not JSON, and a tag that does not exist', async () => {
		await expect(tmCore.tasks.addMany('{oops')).rejects.toThrow(
			"isn't valid JSON"
		);
		await expect(addMany([{ title: 'A' }], 'nope')).rejects.toThrow(
			'Tag "nope" not found'
		);
	});
});
