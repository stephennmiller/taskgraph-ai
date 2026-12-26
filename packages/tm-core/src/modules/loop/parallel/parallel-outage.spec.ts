/**
 * @fileoverview `loop --parallel` when Claude Code fails for a reason that
 * isn't the task's (#1280): nothing more starts, and nothing is blocked
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ParallelLoopRunner } from './parallel-runner.js';
import type {
	ParallelLoopOptions,
	ParallelLoopResult,
	ParallelTask
} from './types.js';
import { runMergingWaves, type WaveMergeDeps } from './wave-merge.js';

vi.mock('./task-worktrees.js', () => ({
	TaskWorktrees: class {
		head = async () => 'abc123';
		assertClean = async () => {};
		prepareWorktreesDir() {}
		ignoreWorktreesDir = async () => {};
		add = async () => ({ createdBranch: true });
		projectIn = async (dir: string) => dir;
		work = async () => ({ commits: 0, uncommitted: false });
		remove = async () => true;
		assertBranchReusable = async () => {};
		recordBranch = async () => {};
	}
}));

const LIMIT = "You've hit your session limit · resets 3:45pm";

describe('ParallelLoopRunner', () => {
	let root: string;

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	/** Run one task on a Claude Code that prints this and exits with this code */
	const run = async (output: string, code: number) => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-outage-'));
		fs.mkdirSync(path.join(root, '.taskgraph', 'worktrees'), {
			recursive: true
		});
		const tasks = {
			list: async () => ({ tasks: [] }),
			getDependencyTree: async () => ({ waves: { waves: [['1']] } }),
			claimNext: async () => ({ task: { id: '1', title: 'Write the lock' } }),
			get: async () => ({ task: { status: 'pending', metadata: {} } }),
			updateStatus: async () => {},
			addSpend: async () => {},
			recordClaimWorker: async () => {}
		};
		const spawner = (
			_command: string,
			_args: string[],
			options: { stdio: [string, number, number] }
		) => {
			fs.writeSync(options.stdio[1], output);
			const child = Object.assign(new EventEmitter(), {
				pid: 4242,
				kill: () => {}
			});
			setImmediate(() => child.emit('close', code, null));
			return child;
		};
		return new ParallelLoopRunner(root, tasks as never, () => 'master').run({
			parallel: 1,
			spawner: spawner as never
		});
	};
	const resultEvent = (fields: object) =>
		`${JSON.stringify({ type: 'result', subtype: 'success', result: LIMIT, ...fields })}\n`;

	it('reports the outage and what Claude said', async () => {
		const result = await run(
			resultEvent({ is_error: true, api_error_status: 429 }),
			1
		);

		expect(result.outage).toBe('limit');
		expect(result.tasks).toMatchObject([
			{ state: 'failed', outage: 'limit', error: LIMIT }
		]);
	});

	it('takes a healthy run whose reply is about a limit as done', async () => {
		const result = await run(resultEvent({ is_error: false }), 0);

		expect(result.outage).toBeUndefined();
		expect(result.tasks).toMatchObject([{ state: 'done' }]);
	});

	it("adds Claude's error text to any other failure", async () => {
		const result = await run('Error: boom\n', 1);

		expect(result.outage).toBeUndefined();
		expect(result.tasks).toMatchObject([
			{ state: 'failed', error: 'exit 1: Error: boom' }
		]);
	});
});

describe('runMergingWaves', () => {
	const task = (id: string, fields: Partial<ParallelTask> = {}) =>
		({
			id,
			title: id,
			branch: `taskgraph/task-${id}`,
			worktree: `/w/${id}`,
			logFile: `/w/${id}.log`,
			state: 'done',
			startedAt: 0,
			finished: true,
			outcome: 'kept',
			...fields
		}) as ParallelTask;
	const limited = (id: string) =>
		task(id, {
			state: 'failed',
			finished: false,
			outcome: 'failed',
			outage: 'limit',
			error: LIMIT
		});
	const wave = (
		tasks: ParallelTask[],
		outage?: ParallelLoopResult['outage']
	): ParallelLoopResult => ({
		tasks,
		readyCount: tasks.length,
		skippedIds: [],
		heldBackIds: [],
		aborted: false,
		...(outage ? { outage } : {})
	});
	const deps = (overrides: Partial<WaveMergeDeps>) => ({
		runWave: vi.fn(async (_: ParallelLoopOptions) => wave([])),
		merge: vi.fn(async () => true),
		resolve: vi.fn(async () => ({ ok: true, costUsd: 0 })),
		remove: async () => true,
		markDone: vi.fn(async () => {}),
		setAside: vi.fn(async () => 'kept'),
		block: vi.fn(async () => {}),
		keepTrust: () => true,
		leftInReview: async () => ({ tasks: [], leftIds: [] }),
		...overrides
	});

	it('merges what finished, then stops without another wave', async () => {
		const d = deps({
			runWave: vi.fn(async () => wave([task('1'), limited('2')], 'limit'))
		});

		const result = await runMergingWaves({ parallel: 2 }, d);

		expect(d.runWave).toHaveBeenCalledOnce();
		expect(d.markDone).toHaveBeenCalledExactlyOnceWith('1');
		expect(d.block).not.toHaveBeenCalled();
		expect(result).toMatchObject({ outage: 'limit', waves: 1 });
	});

	it('leaves conflicting work in review when an outage stops the resolve', async () => {
		const d = deps({
			runWave: vi.fn(async () => wave([task('1'), task('2'), task('3')])),
			merge: vi.fn(async (branch: string) => branch.endsWith('3')),
			resolve: vi.fn(async () => ({
				ok: false,
				costUsd: 0,
				failure: { outage: 'limit' as const, text: LIMIT }
			}))
		});

		const result = await runMergingWaves({ parallel: 3 }, d);

		// Not asked again for task 2; task 3 merges cleanly
		expect(d.resolve).toHaveBeenCalledOnce();
		expect(d.setAside).not.toHaveBeenCalled();
		expect(d.markDone).toHaveBeenCalledExactlyOnceWith('3');
		expect(d.runWave).toHaveBeenCalledOnce();
		expect(result).toMatchObject({ outage: 'limit', errorMessage: LIMIT });
		expect(result.conflictBranch).toBeUndefined();
	});

	it('reports work a stopped resolve left uncommitted as unmerged', async () => {
		const d = deps({
			runWave: vi.fn(async () => wave([task('1')])),
			merge: vi.fn(async () => false),
			resolve: vi.fn(async () => ({
				ok: false,
				costUsd: 0,
				uncommitted: true,
				failure: { outage: 'limit' as const, text: LIMIT }
			}))
		});

		const result = await runMergingWaves({ parallel: 1 }, d);

		expect(result).toMatchObject({ outage: 'limit', unmergedIds: ['1'] });
	});
});
