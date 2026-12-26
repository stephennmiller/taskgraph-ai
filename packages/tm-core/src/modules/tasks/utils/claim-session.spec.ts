import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../../common/types/index.js';
import { createSubtask, createTask } from '../../../testing/task-fixtures.js';
import { setTaskStatusIn } from '../../storage/adapters/file-storage/task-updates.js';
import { claimNextInTasks } from './claim-next.js';
import {
	claimOnStart,
	currentSession,
	isStaleClaim,
	renewClaimsIn
} from './claim-session.js';
import { selectNextTask } from './next-task.js';
import { buildPrimeContext, findUnnotedInProgress } from './prime-context.js';

/** A pid that was in use and has exited */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

const session = (id: string, pid?: number, env: NodeJS.ProcessEnv = {}) =>
	currentSession({
		CLAUDE_CODE_SESSION_ID: id,
		...(pid && { CLAUDE_PID: String(pid) }),
		...env
	})!;

/** Two sessions whose Claude Code runs: this process and its parent */
const a = session('a', process.ppid);
const b = session('b', process.pid);

const start = (tasks: Task[], id: string, by?: typeof a, force?: boolean) =>
	setTaskStatusIn(tasks, id, 'in-progress', { claim: { session: by, force } });
const started = (by: typeof a) =>
	start(
		[
			createTask({ id: 1, title: 'Task' }),
			createTask({ id: 2, title: 'Task' })
		],
		'1',
		by
	).tasks!;

beforeEach(() => {
	vi.stubEnv('TASKGRAPH_SESSION_ID', '');
	vi.stubEnv('TASKGRAPH_LOOP_CHILD', '');
	vi.stubEnv('TASKGRAPH_PARALLEL_WORKER', '');
	vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'b');
	vi.stubEnv('CLAUDE_PID', String(process.pid));
});
afterEach(() => vi.unstubAllEnvs());

describe('currentSession', () => {
	it('is unknown at a plain terminal', () => {
		expect(currentSession({ USER: 'steve', CLAUDE_PID: '1' })).toBeUndefined();
	});

	it("doesn't trust a process an MCP server inherited", () => {
		const mcp = session('a', process.pid, { TASKGRAPH_MCP: 'true' });

		expect(mcp).toEqual({ id: 'a', inLoop: false });
	});
});

describe('set-status in-progress claims (#1286)', () => {
	it('records the session, and frees the task again', () => {
		const tasks = started(a);

		expect(tasks[0].metadata).toMatchObject({
			claimedBy: 'a',
			claimSession: a.process,
			claimVia: 'set-status'
		});
		const back = setTaskStatusIn(tasks, '1', 'pending', {}).tasks!;
		expect(back[0].metadata).toBeUndefined();
		const review = setTaskStatusIn(tasks, '1', 'review', {}).tasks!;
		expect(review[0].metadata).toMatchObject({ claimedBy: 'a' });
		expect(review[0].metadata).not.toHaveProperty('claimSession');
	});

	it('records nothing without a session, or one whose process is unknown', () => {
		for (const by of [undefined, session('a')]) {
			const [task] = start([createTask({ id: 1, title: 'Task' })], '1', by)
				.tasks!;

			expect(task.status).toBe('in-progress');
			expect(task.metadata).toBeUndefined();
		}
	});

	it('leaves a live claim with its holder and names them', () => {
		const { tasks, result } = start(started(a), '1', b);

		expect(tasks).toBeNull();
		expect(result.heldBy?.claimedBy).toBe('a');
	});

	it('names the holder of a claimed subtask', () => {
		const parent = createTask({
			id: 1,
			title: 'Task',
			subtasks: [createSubtask({ id: 1, title: 'Sub', parentId: '1' })]
		});
		const tasks = start([parent], '1.1', a).tasks!;

		expect(tasks[0].subtasks[0].metadata?.claimedBy).toBe('a');
		expect(start(tasks, '1.1', b).result.heldBy?.claimedBy).toBe('a');
	});

	it('takes over with force, and a person with force frees it', () => {
		const taken = start(started(a), '1', b, true).tasks!;
		const freed = start(started(a), '1', undefined, true).tasks!;

		expect(taken[0].metadata?.claimedBy).toBe('b');
		expect(freed[0]).not.toHaveProperty('metadata');
	});

	it("takes over a dead session's claim, and one nobody recorded", () => {
		const dead = started(session('gone', deadPid()));
		const unclaimed = [
			createTask({ id: 1, title: 'Task', status: 'in-progress' })
		];

		for (const tasks of [dead, unclaimed]) {
			const outcome = start(tasks, '1', b);
			expect(outcome.result.heldBy).toBeUndefined();
			expect(outcome.tasks?.[0].metadata?.claimedBy).toBe('b');
		}
	});

	it('keeps the claim through /clear, which changes the ID only', () => {
		const cleared = session('a2', process.ppid);

		const { tasks, result } = start(started(a), '1', cleared);

		expect(result.heldBy).toBeUndefined();
		expect(tasks).toBeNull();
	});

	it('follows a session resumed in a new process', () => {
		const resumed = session('a', process.pid);

		const { tasks } = start(started(a), '1', resumed);

		expect(tasks?.[0].metadata?.claimSession).toBe(resumed.process);
	});

	it("never replaces a parallel run's claim from inside its worker", () => {
		const task = {
			...createTask({ id: 1, title: 'Task', status: 'in-progress' }),
			metadata: { claimedBy: 'steve', claimPid: process.ppid }
		};
		const worker = session('w', process.pid, {
			TASKGRAPH_PARALLEL_WORKER: '1'
		});

		expect(claimOnStart(task, { session: worker, started: true })).toEqual({
			item: task
		});
	});

	it('names who took a task with next --claim, except the same person', () => {
		vi.stubEnv('USER', 'steve');
		const by = (claimedBy: string) =>
			start(
				[
					{
						...createTask({ id: 1, title: 'Task', status: 'in-progress' }),
						metadata: { claimedBy }
					}
				],
				'1',
				b
			);

		expect(by('alice').result.heldBy).toEqual({ claimedBy: 'alice' });
		expect(by('steve')).toMatchObject({ tasks: null });
		expect(by('steve').result.heldBy).toBeUndefined();
	});
});

describe('which claims hide a task', () => {
	it("next skips a live session's task and offers a dead one's", () => {
		const dead = started(session('gone', deadPid()));

		expect(selectNextTask(started(a), { claimant: 'b' })?.id).toBe('2');
		expect(selectNextTask(started(a), { claimant: 'a' })?.id).toBe('1');
		expect(selectNextTask(dead, { claimant: 'b' })?.id).toBe('1');
	});

	it('next at a terminal still offers it', () => {
		vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
		vi.stubEnv('CLAUDE_PID', '');

		expect(selectNextTask(started(a), { claimant: 'steve' })?.id).toBe('1');
	});

	it('a set-status claim from another host never hides the task', () => {
		const [task] = started(a);
		const tasks = [
			{ ...task, metadata: { ...task.metadata, claimSession: '1@elsewhere' } }
		];

		expect(isStaleClaim(tasks[0].metadata)).toBe(false);
		expect(selectNextTask(tasks, { claimant: 'b' })?.id).toBe('1');
		expect(start(tasks, '1', b).result.heldBy).toBeUndefined();
	});

	it("next --claim records the session, and resumes a dead one's task", () => {
		const claimAs = (tasks: Task[], by: typeof a) =>
			claimNextInTasks(tasks, by.id, undefined, new Set(), {
				session: by.process
			});
		const one = [createTask({ id: 1, title: 'Task' })];

		const live = claimAs(one, a)!;
		const dead = claimAs(one, session('gone', deadPid()))!;

		expect(live.claim.task.metadata?.claimSession).toBe(a.process);
		expect(claimAs(live.tasks, b)).toBeNull();
		expect(claimAs(dead.tasks, b)?.claim.claimedBy).toBe('b');
	});

	it('is stale when the process started after the claim: a reused number', () => {
		const metadata = {
			claimedBy: 'a',
			claimSession: a.process,
			claimedAt: '2020-01-01T00:00:00.000Z'
		};

		expect(isStaleClaim(metadata)).toBe(true);
	});

	it('stays live to a server that ran while the machine slept', () => {
		// process.uptime() doesn't count the sleep
		const awake = process.uptime() - 8 * 3600;
		vi.spyOn(process, 'uptime').mockReturnValue(awake);

		expect(isStaleClaim(started(a)[0].metadata)).toBe(false);
		vi.restoreAllMocks();
	});

	it("can't tell from a sandbox that doesn't show its own Claude Code", () => {
		vi.stubEnv('CLAUDE_PID', String(deadPid()));

		expect(isStaleClaim(started(session('gone', deadPid()))[0].metadata)).toBe(
			false
		);
	});
});

describe('renewClaimsIn', () => {
	const resumed = session('gone', process.ppid);

	it("puts a resumed session's process on its own dead claims", () => {
		const parent = createTask({
			id: 1,
			title: 'Task',
			subtasks: [createSubtask({ id: 1, title: 'Sub', parentId: '1' })]
		});
		const before = start([parent], '1.1', session('gone', deadPid())).tasks!;

		const tasks = renewClaimsIn(before, resumed)!;

		expect(tasks[0].subtasks[0].metadata).toMatchObject({
			claimedBy: 'gone',
			claimSession: resumed.process,
			claimVia: 'set-status'
		});
		expect(isStaleClaim(tasks[0].subtasks[0].metadata)).toBe(false);
		expect(renewClaimsIn(tasks, resumed)).toBeNull();
	});

	it("leaves another session's claims, and a session whose process is unknown", () => {
		const dead = started(session('gone', deadPid()));

		expect(renewClaimsIn(dead, b)).toBeNull();
		expect(renewClaimsIn(dead, session('gone'))).toBeNull();
		expect(renewClaimsIn(dead, undefined)).toBeNull();
	});
});

describe('prime and other sessions', () => {
	const since = new Date('2026-01-01');

	it("leaves another live session's task out of what's in progress", () => {
		const tasks = started(a);

		const other = buildPrimeContext(tasks, { tag: 'master', session: b });

		expect(other.inProgress).toEqual([]);
		expect(other.heldByOthers?.map((t) => t.id)).toEqual(['1']);
		expect(other.ready.map((t) => t.id)).toEqual(['2']);
		expect(findUnnotedInProgress(tasks, since, b)).toEqual([]);
	});

	it('shows it to its own session, a person and a loop session', () => {
		const tasks = started(a);
		const loop = session('l', process.pid, { TASKGRAPH_LOOP_CHILD: '1' });

		for (const by of [a, undefined, loop]) {
			const context = buildPrimeContext(tasks, { tag: 'master', session: by });
			expect(context.inProgress.map((t) => t.id)).toEqual(['1']);
			expect(context).not.toHaveProperty('heldByOthers');
			expect(findUnnotedInProgress(tasks, since, by)).toHaveLength(1);
		}
	});

	it('goes by a subtask’s own claim before its parent’s', () => {
		const parent = createTask({
			id: 1,
			title: 'Task',
			subtasks: [1, 2, 3].map((id) =>
				createSubtask({ id, title: 'Sub', parentId: '1' })
			)
		});
		let tasks = start([parent], '1', a).tasks!;
		tasks = start(tasks, '1.1', b).tasks!;
		tasks = start(tasks, '1.2', undefined).tasks!;

		const context = buildPrimeContext(tasks, { tag: 'master', session: b });

		expect(context.inProgress.map((t) => t.id)).toEqual(['1.1']);
		expect(context.heldByOthers?.map((t) => t.id)).toEqual(['1.2']);
		expect(context.ready).toEqual([]);
	});
});
