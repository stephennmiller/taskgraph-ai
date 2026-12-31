/**
 * remove-task, remove-subtask and clear-subtasks on tasks as stored: what
 * each removes, that a bad ID changes nothing, and that dependencies, their
 * provenance marks and related / discovered-from links go with what was
 * removed (but links to archived tasks stay).
 */

import { describe, expect, it } from 'vitest';
import type { Task } from '../../../common/types/index.js';
import { validateTaskDependencies } from '../../dependencies/dependency-check.js';
import {
	type ParentDoneGuard,
	settleChangedParents,
	subtaskShapes
} from './parent-status.js';
import {
	clearSubtasksIn,
	previewTaskRemoval,
	removeSubtasksIn,
	removeTasksIn
} from './task-removal.js';

type Raw = Record<string, any>;

const tasksOf = (): Raw[] => [
	{ id: 1, title: 'One', status: 'pending', dependencies: [] },
	{
		id: 2,
		title: 'Two',
		status: 'pending',
		priority: 'high',
		dependencies: [1],
		subtasks: [
			{ id: 1, title: 'Two.1', status: 'pending', dependencies: [] },
			{
				id: 2,
				title: 'Two.2',
				description: '',
				status: 'done',
				// sibling 2.1 (the number) and task 1 (the string)
				dependencies: [1, '1'],
				metadata: {
					owner: 'kim',
					dependencySources: { 2.1: 'inferred', 1: 'inferred' }
				}
			}
		]
	},
	{
		id: 3,
		title: 'Three',
		status: 'pending',
		dependencies: [1, '2.2'],
		metadata: {
			jira: 'A-3',
			dependencySources: { 1: 'inferred' },
			taskLinks: { 1: 'related', 2.2: 'discovered-from', 7: 'related' }
		}
	}
];

const none = new Set<string>();
const asTasks = (tasks: Raw[]) => tasks as unknown as Task[];

describe('removeTasksIn', () => {
	it('names the tasks that depended on a removed one', () => {
		const { droppedDependents } = removeTasksIn(
			asTasks(tasksOf()),
			['1'],
			'master',
			none
		);

		expect(droppedDependents.map(String)).toEqual(['2', '2.2', '3']);
	});

	it('removes a task and every dependency, mark and link on it', () => {
		const tasks = tasksOf();

		const result = removeTasksIn(
			asTasks(tasks),
			['1'],
			'master',
			new Set(['7'])
		);

		expect(tasks.map((t) => t.id)).toEqual([2, 3]);
		expect(tasks[0].dependencies).toEqual([]);
		expect(tasks[0].subtasks[1].dependencies).toEqual([1]);
		expect(tasks[1].dependencies).toEqual(['2.2']);
		// The link to archived task 7 stays
		expect(tasks[1].metadata).toEqual({
			jira: 'A-3',
			taskLinks: { 2.2: 'discovered-from', 7: 'related' }
		});
		expect(result).toMatchObject({
			messages: ["Successfully removed task 1 from tag 'master'"],
			removedTaskNumbers: [1],
			danglingDependents: 0
		});
		expect(result.removedTasks[0]).toMatchObject({ id: 1, title: 'One' });
	});

	it("drops references to a removed task's subtasks", () => {
		const tasks = tasksOf();

		removeTasksIn(asTasks(tasks), ['2'], 'master', new Set(['7']));

		expect(tasks[1].dependencies).toEqual([1]);
		expect(tasks[1].metadata.taskLinks).toEqual({ 1: 'related', 7: 'related' });
	});

	it('removes a subtask, giving its parent as a number', () => {
		const tasks = tasksOf();

		const result = removeTasksIn(asTasks(tasks), ['2.2'], 'dev', none);

		expect(tasks[1].subtasks.map((s: Raw) => s.id)).toEqual([1]);
		expect(tasks[2].dependencies).toEqual([1]);
		expect(result.removedTasks[0]).toMatchObject({ id: 2, parentTaskId: 2 });
		expect(result.messages).toEqual([
			"Successfully removed subtask 2.2 from tag 'dev'"
		]);
		expect(result.removedTaskNumbers).toEqual([]);
	});

	it('drops references to a subtask named with a leading zero (#805)', () => {
		const tasks = tasksOf();

		const result = removeTasksIn(asTasks(tasks), ['2.02'], 'master', none);

		expect(tasks[2].dependencies).toEqual([1]);
		expect(tasks[2].metadata.taskLinks).toEqual({ 1: 'related', 7: 'related' });
		expect(result.danglingDependents).toBe(0);
	});

	it('drops a dependency stored as "2.02", which older versions wrote (#864)', () => {
		const tasks = [
			...tasksOf(),
			{ id: 4, title: 'Four', dependencies: ['2.02'] }
		];

		const result = removeTasksIn(asTasks(tasks), ['2.2'], 'master', none);

		expect(tasks[3].dependencies).toEqual([]);
		expect(result.danglingDependents).toBe(0);
	});

	it('changes nothing when any ID names nothing', () => {
		const tasks = tasksOf();

		expect(() =>
			removeTasksIn(asTasks(tasks), ['1', '99', '2.9'], 'master', none)
		).toThrow("The following tasks were not found in tag 'master': 99, 2.9");
		expect(tasks).toEqual(tasksOf());
	});

	it('refuses a malformed subtask ID rather than removing its task', () => {
		const tasks = tasksOf();

		expect(() =>
			removeTasksIn(asTasks(tasks), ['2.', '2.1.1'], 'master', none)
		).toThrow("The following tasks were not found in tag 'master': 2., 2.1.1");
		expect(tasks).toEqual(tasksOf());
	});

	it('refuses an ID with trailing text rather than reading its number', () => {
		const tasks = tasksOf();

		expect(() =>
			removeTasksIn(asTasks(tasks), ['1x', '2.1x'], 'master', none)
		).toThrow("The following tasks were not found in tag 'master': 1x, 2.1x");
		expect(tasks).toEqual(tasksOf());
	});

	it('skips an ID gone already: listed twice, or under a removed task', () => {
		const tasks = tasksOf();

		const result = removeTasksIn(asTasks(tasks), ['2', '2', '2.1'], 'm', none);

		expect(result.removedTasks).toHaveLength(1);
		expect(tasks.map((t) => t.id)).toEqual([1, 3]);
	});

	it('counts tasks left depending on a missing task', () => {
		const tasks = [...tasksOf(), { id: 4, dependencies: [42], title: 'x' }];

		const result = removeTasksIn(asTasks(tasks), ['1'], 'master', none);

		expect(result.danglingDependents).toBe(1);
	});
});

describe('previewTaskRemoval', () => {
	it('lists what exists, what does not, subtasks and dependents', () => {
		expect(
			previewTaskRemoval(asTasks(tasksOf()), ['1', '2.2', '9', '2'])
		).toEqual({
			found: [
				{ id: '1', title: 'One' },
				{ id: '2.2', title: 'Two.2', parent: { id: '2', title: 'Two' } },
				{ id: '2', title: 'Two' }
			],
			missing: ['9'],
			subtaskCount: 2,
			dependents: [{ id: '1', dependentIds: ['2', '3'] }]
		});
	});

	it('lists the dependents of a task named with a leading zero (#864)', () => {
		expect(previewTaskRemoval(asTasks(tasksOf()), ['01']).dependents).toEqual([
			{ id: '01', dependentIds: ['2', '3'] }
		]);
	});
});

describe('removeSubtasksIn', () => {
	const options = { highestArchivedId: 0, archivedIds: none };

	it('deletes a subtask and drops the key with the last one', () => {
		const tasks = tasksOf();

		const result = removeSubtasksIn(asTasks(tasks), ['2.1', '2.2'], options);

		expect(result).toEqual([null, null]);
		expect(tasks[1]).not.toHaveProperty('subtasks');
		expect(tasks[2].dependencies).toEqual([1]);
		expect(tasks[2].metadata.taskLinks).toEqual({ 1: 'related' });
	});

	it('converts a subtask to a task above the archived IDs, keeping its marks', () => {
		const tasks = tasksOf();

		const [converted] = removeSubtasksIn(asTasks(tasks), ['2.2'], {
			...options,
			convert: true,
			highestArchivedId: 8
		}) as Raw[];

		expect(converted).toEqual({
			id: 9,
			title: 'Two.2',
			description: 'Two.2',
			details: '',
			status: 'done',
			// Sibling 2.1 is now the full ID, task 1 as it was; not the old parent
			dependencies: ['2.1', '1'],
			priority: 'high',
			metadata: {
				owner: 'kim',
				dependencySources: { 2.1: 'inferred', 1: 'inferred' }
			}
		});
		expect(tasks.at(-1)).toBe(converted);
		// What depended on the subtask now depends on the task
		expect(tasks[2].dependencies).toEqual([1, 9]);
	});

	it("doesn't make the new task wait on its old parent, which would loop (#803)", () => {
		const sub = (id: number, dependencies: number[]) => ({
			id,
			title: `One.${id}`,
			status: 'pending',
			dependencies
		});
		const tasks = asTasks([
			{
				id: 1,
				title: 'One',
				status: 'pending',
				dependencies: [],
				subtasks: [sub(1, []), sub(2, [1]), sub(3, [2])]
			}
		] as Raw[]);

		const [converted] = removeSubtasksIn(tasks, ['1.2'], {
			...options,
			convert: true
		}) as Raw[];

		expect(converted.dependencies).toEqual(['1.1']);
		// 1.3 now waits on the new task, which doesn't wait on task 1
		expect(validateTaskDependencies(tasks).issues).toEqual([]);
	});

	// The service saves nothing when this throws
	it('throws when an ID is not a subtask that exists', () => {
		const remove = (id: string) =>
			removeSubtasksIn(asTasks(tasksOf()), ['2.1', id], options);

		expect(() => remove('2')).toThrow('Invalid subtask ID format: 2.');
		expect(() => remove('9.1')).toThrow(
			"Task 9 not found, so subtask 9.1 doesn't exist"
		);
		expect(() => remove('2.9')).toThrow('Subtask 2.9 not found');
	});

	it.each(['2.1x', '2.1.5', '2.1 oops', '2x.1'])(
		'refuses %s, changing nothing (#539)',
		(id) => {
			const tasks = tasksOf();

			expect(() => removeSubtasksIn(asTasks(tasks), [id], options)).toThrow(
				`Invalid subtask ID format: ${id}.`
			);
			expect(tasks).toEqual(tasksOf());
		}
	);
});

describe('clearSubtasksIn', () => {
	it('clears the given tasks and reports those with none', () => {
		const tasks = tasksOf();

		const result = clearSubtasksIn(asTasks(tasks), '2, 1, 2');

		expect(result).toEqual({
			cleared: [{ id: 2, title: 'Two', count: 2 }],
			empty: [{ id: 1, title: 'One' }]
		});
		expect(tasks[1].subtasks).toEqual([]);
		expect(tasks[2].dependencies).toEqual([1]);
	});

	it('reads "02" as task 2, once with "2" (#874)', () => {
		const tasks = tasksOf();

		const result = clearSubtasksIn(asTasks(tasks), '02,2');

		expect(result.cleared).toEqual([{ id: 2, title: 'Two', count: 2 }]);
		expect(tasks[1].subtasks).toEqual([]);
	});

	it('clears every task with "all"', () => {
		const result = clearSubtasksIn(asTasks(tasksOf()), 'all');

		expect(result.cleared.map((t) => t.id)).toEqual([2]);
		expect(result.empty.map((t) => t.id)).toEqual([1, 3]);
	});

	it.each([
		[
			'2.1',
			'2.1 is a subtask, not a task',
			/remove-task 2\.1` for one subtask, or `taskgraph clear-subtasks --id=2` for all/
		],
		['x', '"x" isn\'t a task ID', /--id=3,5/],
		['9', 'Task 9 not found', undefined]
	])('refuses %s, changing nothing', (id, message, hint) => {
		const tasks = tasksOf();

		let error: any;
		try {
			clearSubtasksIn(asTasks(tasks), `2,${id}`);
		} catch (caught) {
			error = caught;
		}

		expect(error.message).toBe(message);
		if (hint) expect(error.hint).toMatch(hint);
		expect(tasks).toEqual(tasksOf());
	});
});

describe('parent status after a subtask is removed (#1042)', () => {
	const options = { highestArchivedId: 0, archivedIds: none };
	// Task 2 in progress: 2.2 done, 2.1 the last open subtask
	const started = (status = 'in-progress') => {
		const tasks = tasksOf();
		tasks[1].status = status;
		tasks[1].metadata = { claimedBy: 'alice' };
		return tasks;
	};
	// As FileStorage saves a write: parents whose subtasks changed settle
	const save = (tasks: Task[], write: () => void, guard?: ParentDoneGuard) => {
		const before = subtaskShapes(tasks);
		write();
		settleChangedParents(before, tasks, guard);
	};

	it('marks the parent done, keeping its claim, when the last open subtask goes', () => {
		const viaSubtask = started();
		const viaTask = started();

		save(asTasks(viaSubtask), () =>
			removeSubtasksIn(asTasks(viaSubtask), ['2.1'], options)
		);
		save(asTasks(viaTask), () =>
			removeTasksIn(asTasks(viaTask), ['2.1'], 'master', none)
		);

		for (const tasks of [viaSubtask, viaTask]) {
			expect(tasks[1].status).toBe('done');
			expect(tasks[1].metadata).toEqual({ claimedBy: 'alice' });
		}
	});

	it('keeps it in progress while its own checklist is unchecked, and leaves review alone', () => {
		const gated = started();
		const review = started('review');

		save(
			asTasks(gated),
			() => removeSubtasksIn(asTasks(gated), ['2.1'], options),
			() => new Error('unchecked')
		);
		save(asTasks(review), () =>
			removeSubtasksIn(asTasks(review), ['2.1'], options)
		);

		expect(gated[1].status).toBe('in-progress');
		expect(review[1].status).toBe('review');
	});
});

it('remove-subtask --convert keeps the fields the subtask carried (#1043)', () => {
	const tasks = tasksOf();
	const kept = {
		testStrategy: 'unit tests',
		acceptanceCriteria: [{ text: 'works', checked: false }],
		assignee: 'alice',
		tags: ['api'],
		createdAt: '2026-01-01T00:00:00.000Z'
	};
	Object.assign(tasks[1].subtasks[0], kept, { parentId: '2' });

	const [converted] = removeSubtasksIn(asTasks(tasks), ['2.1'], {
		highestArchivedId: 0,
		archivedIds: none,
		convert: true
	}) as Raw[];

	expect(converted).toMatchObject({ ...kept, id: 4, priority: 'high' });
	expect(converted).not.toHaveProperty('parentId');
});
