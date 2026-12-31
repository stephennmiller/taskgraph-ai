import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import type { Task, TaskStatus } from '../../../common/types/index.js';
import { createSubtask, createTask } from '../../../testing/task-fixtures.js';
import {
	bottlenecks,
	criticalPath,
	explainBlockers,
	parallelWaves
} from '../../dependencies/index.js';
import { isStaleClaim } from './claim-session.js';
import {
	nextTaskSequence,
	selectNextTask,
	unfinishedUnderDone
} from './next-task.js';
import { parentDoneGate } from './parent-status.js';

/** A pid that was in use and has exited */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const claimed = (task: Task, metadata: Record<string, unknown>): Task => ({
	...task,
	metadata
});

describe('selectNextTask', () => {
	it('ranks critical above high', () => {
		const next = selectNextTask([
			createTask({ id: 1, title: 'High', priority: 'high' }),
			createTask({ id: 2, title: 'Critical', priority: 'critical' })
		]);

		expect(next?.id).toBe('2');
	});

	it('treats a cancelled task as satisfying a dependency', () => {
		const next = selectNextTask([
			createTask({ id: 1, title: 'Dropped', status: 'cancelled' }),
			createTask({ id: 2, title: 'Waiting', dependencies: ['1'] })
		]);

		expect(next?.id).toBe('2');
	});

	it('treats a cancelled subtask as satisfying a sibling dependency', () => {
		const next = selectNextTask([
			createTask({
				id: 1,
				title: 'Parent',
				status: 'in-progress',
				subtasks: [
					createSubtask({
						id: 1,
						title: 'Dropped',
						parentId: '1',
						status: 'cancelled'
					}),
					createSubtask({
						id: 2,
						title: 'Waiting',
						parentId: '1',
						dependencies: [1]
					})
				]
			})
		]);

		expect(next?.id).toBe('1.2');
	});

	it('returns null when nothing is eligible', () => {
		expect(
			selectNextTask([createTask({ id: 1, title: 'x', status: 'done' })])
		).toBeNull();
	});

	it('treats a task with no status as pending', () => {
		const next = selectNextTask([
			{
				...createTask({ id: 1, title: 'No status' }),
				status: undefined as never
			}
		]);

		expect(next?.id).toBe('1');
	});

	it('prefers a subtask of an in-progress task over a higher-priority task', () => {
		const next = selectNextTask([
			createTask({ id: 1, title: 'Urgent', priority: 'critical' }),
			createTask({
				id: 2,
				title: 'Started',
				status: 'in-progress',
				priority: 'low',
				subtasks: [createSubtask({ id: 1, title: 'Step', parentId: '2' })]
			})
		]);

		expect(next?.id).toBe('2.1');
	});

	it('resumes an in-progress task before a higher-priority pending one (#951)', () => {
		const next = selectNextTask([
			createTask({ id: 1, title: 'Urgent', priority: 'critical' }),
			createTask({
				id: 2,
				title: 'Left mid-way by a killed loop',
				status: 'in-progress',
				priority: 'low'
			})
		]);

		expect(next?.id).toBe('2');
	});

	it('skips a task someone else claimed, for the claimant asking (#1044)', () => {
		const tasks = [
			claimed(createTask({ id: 1, title: 'Claimed', status: 'in-progress' }), {
				claimedBy: 'parallel-run',
				claimedAt: 'then'
			}),
			createTask({ id: 2, title: 'Free' })
		];

		expect(selectNextTask(tasks, { claimant: 'me' })?.id).toBe('2');
		expect(selectNextTask(tasks, { claimant: 'parallel-run' })?.id).toBe('1');
		expect(selectNextTask(tasks)?.id).toBe('1');
	});

	it("skips a task a live parallel run holds under the asker's own name (#1044)", () => {
		const tasks = [
			claimed(createTask({ id: 1, title: 'Running', status: 'in-progress' }), {
				claimedBy: 'me',
				// Another live process here: the run in another terminal
				claimPid: process.ppid,
				claimHost: os.hostname()
			}),
			createTask({ id: 2, title: 'Free' })
		];

		expect(selectNextTask(tasks, { claimant: 'me' })?.id).toBe('2');
	});

	it('skips the subtasks of a task someone else claimed (#1044)', () => {
		const next = selectNextTask(
			[
				claimed(
					createTask({
						id: 1,
						title: 'Claimed',
						status: 'in-progress',
						subtasks: [createSubtask({ id: 1, title: 'Step', parentId: '1' })]
					}),
					{ claimedBy: 'other' }
				),
				createTask({ id: 2, title: 'Free' })
			],
			{ claimant: 'me' }
		);

		expect(next?.id).toBe('2');
	});

	it('hands out a task whose claiming process died (#1044)', () => {
		const next = selectNextTask(
			[
				claimed(
					createTask({ id: 1, title: 'Stranded', status: 'in-progress' }),
					{ claimedBy: 'other', claimPid: deadPid(), claimHost: os.hostname() }
				),
				createTask({ id: 2, title: 'Free' })
			],
			{ claimant: 'me' }
		);

		expect(next?.id).toBe('1');
	});

	it('skips subtasks whose parent still waits on an unfinished task', () => {
		const next = selectNextTask([
			createTask({ id: 1, title: 'Database', status: 'review' }),
			createTask({
				id: 2,
				title: 'Started early',
				status: 'in-progress',
				dependencies: ['1'],
				subtasks: [createSubtask({ id: 1, title: 'Step', parentId: '2' })]
			}),
			createTask({ id: 3, title: 'Ready' })
		]);

		expect(next?.id).toBe('3');
	});

	it("offers subtasks once the parent's dependencies are done", () => {
		const next = selectNextTask([
			createTask({ id: 1, title: 'Database', status: 'done' }),
			createTask({
				id: 2,
				title: 'Started',
				status: 'in-progress',
				dependencies: ['1', '2.2'],
				subtasks: [
					createSubtask({ id: 1, title: 'Step', parentId: '2' }),
					createSubtask({ id: 2, title: 'Later', parentId: '2' })
				]
			})
		]);

		// The parent's dependency on its own subtask doesn't hold its subtasks
		// back; 2.2 comes first because task 2 waits on it
		expect(next?.id).toBe('2.2');
	});

	it('offers subtasks when the parent lists itself as a dependency', () => {
		const next = selectNextTask([
			createTask({
				id: 2,
				title: 'Lists itself',
				status: 'in-progress',
				dependencies: ['2'],
				subtasks: [createSubtask({ id: 1, title: 'Step', parentId: '2' })]
			})
		]);

		// The graph ignores a self-dependency, so `why 2.1` says not blocked
		expect(next?.id).toBe('2.1');
	});

	it('counts an expanded task once when ranking what a task unblocks', () => {
		const next = selectNextTask([
			createTask({ id: 1, title: 'Unblocks one expanded task' }),
			createTask({ id: 2, title: 'Unblocks two tasks' }),
			createTask({
				id: 3,
				title: 'Expanded',
				dependencies: ['1'],
				subtasks: Array.from({ length: 10 }, (_, i) =>
					createSubtask({ id: i + 1, title: `Step ${i + 1}`, parentId: '3' })
				)
			}),
			createTask({ id: 4, title: 'Waits on 2', dependencies: ['2'] }),
			createTask({ id: 5, title: 'Waits on 2', dependencies: ['2'] })
		]);

		// Task 1 holds up one task (however many subtasks it has), task 2 two
		expect(next?.id).toBe('2');
	});

	it('orders ids numerically, so 2 comes before 10', () => {
		const next = selectNextTask([
			createTask({ id: 10, title: 'Ten' }),
			createTask({ id: 2, title: 'Two' })
		]);

		expect(next?.id).toBe('2');
	});

	describe('subtask dependencies', () => {
		const project = (dependencies: (string | number)[]) => [
			createTask({
				id: 1,
				title: 'Parent',
				status: 'in-progress',
				// Lower than task 2, so task 2 wins when no subtask is eligible
				priority: 'low',
				subtasks: [
					createSubtask({ id: 1, title: 'S1', dependencies } as any),
					createSubtask({ id: 2, title: 'S2', status: 'done' })
				]
			}),
			createTask({ id: 2, title: 'Other', priority: 'medium' })
		];

		it('reads a string without a dot as a task, not a sibling', () => {
			// "2" is task 2 (pending), so 1.1 waits although sibling 1.2 is done
			expect(selectNextTask(project(['2']))?.id).toBe('2');
		});

		it('reads a bare number as a sibling subtask', () => {
			const next = selectNextTask(project([2]));

			expect(next?.id).toBe('1.1');
			expect(next?.dependencies).toEqual(['1.2']);
		});

		it('reads a number of 100 or more as a task', () => {
			const tasks = project([100]);
			tasks.push(
				createTask({ id: 100, title: 'Far', status: 'done', priority: 'low' })
			);

			expect(selectNextTask(tasks)?.id).toBe('1.1');
		});
	});
	// next, why and graph share one rule for a dependency on a subtask (#658)
	describe('a dependency on a subtask, as why and graph read it', () => {
		const agree = (tasks: Task[], id: string) => {
			expect(selectNextTask(tasks)?.id).toBe(id);
			expect(explainBlockers(tasks, id).blocked).toBe(false);
			expect(parallelWaves(tasks).waves[0]).toContain(id);
		};

		it('offers a task that depends on its own subtask', () => {
			agree(
				[
					createTask({
						id: 1,
						title: 'Task',
						dependencies: ['1.1'],
						subtasks: [createSubtask({ id: 1, title: 'Sub', parentId: '1' })]
					})
				],
				'1'
			);
		});

		it('counts a done subtask of a task in review', () => {
			agree(
				[
					createTask({ id: 7, title: 'Waiting', dependencies: ['8.1'] }),
					createTask({
						id: 8,
						title: 'In review',
						status: 'review',
						subtasks: [
							createSubtask({
								id: 1,
								title: 'Done',
								parentId: '8',
								status: 'done'
							})
						]
					})
				],
				'7'
			);
		});

		it('counts a pending subtask of a done task as finished', () => {
			const tasks = [
				createTask({
					id: 13,
					title: 'Done',
					status: 'done',
					subtasks: [createSubtask({ id: 1, title: 'Left', parentId: '13' })]
				}),
				createTask({ id: 14, title: 'Waiting', dependencies: ['13.1'] })
			];

			agree(tasks, '14');
			expect(bottlenecks(tasks)).toEqual([]);
			expect(criticalPath(tasks)).toEqual(['14']);
		});
	});
});

describe('isStaleClaim', () => {
	const host = os.hostname();

	it('is stale only when its process on this host is gone', () => {
		expect(isStaleClaim({ claimPid: deadPid(), claimHost: host })).toBe(true);
		expect(isStaleClaim({ claimPid: process.pid, claimHost: host })).toBe(
			false
		);
	});

	it('is not stale while the worker it spawned is alive (#1051)', () => {
		const dead = deadPid();
		expect(
			isStaleClaim({
				claimPid: dead,
				claimHost: host,
				claimWorkerPid: process.pid
			})
		).toBe(false);
		expect(
			isStaleClaim({ claimPid: dead, claimHost: host, claimWorkerPid: dead })
		).toBe(true);
	});

	it('never calls a claim without a pid, or from another host, stale', () => {
		expect(isStaleClaim({ claimedBy: 'a' })).toBe(false);
		expect(isStaleClaim(undefined)).toBe(false);
		expect(isStaleClaim({ claimPid: deadPid(), claimHost: 'elsewhere' })).toBe(
			false
		);
		expect(isStaleClaim({ claimPid: '1', claimHost: host })).toBe(false);
	});
});

describe('nextTaskSequence', () => {
	const tasks = (): Task[] => [
		createTask({ id: 1, title: 'Schema', priority: 'high' }),
		createTask({ id: 2, title: 'API', dependencies: ['1'] }),
		createTask({
			id: 3,
			title: 'Profile',
			status: 'in-progress',
			subtasks: [
				createSubtask({ id: 1, title: 'Form', parentId: '3' }),
				createSubtask({
					id: 2,
					title: 'Avatar',
					parentId: '3',
					dependencies: [1]
				})
			]
		}),
		createTask({
			id: 4,
			title: 'Docs',
			priority: 'low',
			dependencies: ['2', '3']
		})
	];
	const ids = (picked: Task[]) => picked.map((t) => String(t.id));

	it('picks in next order, each pick done before the next, so dependents follow', () => {
		expect(ids(nextTaskSequence(tasks(), 10))).toEqual([
			'3.1',
			'3.2',
			'1',
			'2',
			'4'
		]);
	});

	it('stops at the limit, and leaves the tasks it was given unchanged', () => {
		const given = tasks();
		expect(ids(nextTaskSequence(given, 2))).toEqual(['3.1', '3.2']);
		expect(given[2].status).toBe('in-progress');
		expect(given[2].subtasks[0].status).toBe('pending');
	});

	it('counts a task picked whole as done with its subtasks', () => {
		const picked = nextTaskSequence(
			[
				createTask({
					id: 1,
					title: 'Whole',
					subtasks: [createSubtask({ id: 1, title: 'Step', parentId: '1' })]
				}),
				createTask({ id: 2, title: 'After', dependencies: ['1'] })
			],
			10
		);
		expect(ids(picked)).toEqual(['1', '2']);
	});

	// A parent settles as set-status settles it (#1042)
	const parentWith = (
		extra: Partial<Task>,
		first: TaskStatus = 'pending'
	): Task[] => [
		createTask({
			id: 3,
			title: 'Profile',
			status: 'in-progress',
			...extra,
			subtasks: [
				createSubtask({ id: 1, title: 'Form', parentId: '3', status: first }),
				createSubtask({ id: 2, title: 'Avatar', parentId: '3' })
			]
		}),
		createTask({ id: 4, title: 'Docs', dependencies: ['3'] })
	];

	it('counts a parent done when its other subtasks were cancelled', () => {
		expect(ids(nextTaskSequence(parentWith({}, 'cancelled'), 10))).toEqual([
			'3.2',
			'4'
		]);
	});

	it('picks a parent again when its own criteria stay unchecked', () => {
		const picked = nextTaskSequence(
			parentWith({ acceptanceCriteria: ['Profile page loads'] }),
			10,
			{ guardDone: parentDoneGate([]) }
		);
		expect(ids(picked)).toEqual(['3.1', '3.2', '3', '4']);
	});
});

describe('unfinishedUnderDone', () => {
	const tasks = [
		createTask({ id: '1', title: 'T1', status: 'done' }),
		createTask({ id: '2', title: 'T2', status: 'pending' }),
		createTask({
			id: '3',
			title: 'T3',
			status: 'done',
			dependencies: ['1', '2'],
			subtasks: [
				createSubtask({ id: '1', title: 'T1', parentId: '3', status: 'done' }),
				createSubtask({
					id: '2',
					title: 'T2',
					parentId: '3',
					status: 'pending'
				}),
				createSubtask({
					id: '4',
					title: 'T4',
					parentId: '3',
					status: 'cancelled'
				})
			]
		}),
		createTask({
			id: '4',
			title: 'T4',
			status: 'in-progress',
			subtasks: [
				createSubtask({
					id: '1',
					title: 'T1',
					parentId: '4',
					status: 'pending'
				}),
				createSubtask({
					id: '2',
					title: 'T2',
					parentId: '4',
					status: 'done',
					dependencies: ['4.1']
				})
			]
		})
	];

	it('names the open dependencies and subtasks of a task', () => {
		expect(unfinishedUnderDone(tasks, ['3'])).toEqual([
			{ taskId: '3', dependencies: ['2'], subtasks: ['3.2'] }
		]);
	});

	it('names the open dependencies of a subtask', () => {
		expect(unfinishedUnderDone(tasks, ['4.2'])).toEqual([
			{ taskId: '4.2', dependencies: ['4.1'], subtasks: [] }
		]);
	});

	it('leaves out a task with nothing open, and an unknown ID', () => {
		expect(unfinishedUnderDone(tasks, ['1', '9', '3.9'])).toEqual([]);
	});
});
