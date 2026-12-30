import { describe, expect, it } from 'vitest';
import type { Task } from '../../common/types/index.js';
import { explainNothingReady } from './nothing-ready.js';

const task = (id: string, status: string, extra: object = {}) =>
	({
		id,
		title: `Task ${id}`,
		status,
		dependencies: [],
		...extra
	}) as unknown as Task;
const on = (...dependencies: string[]) => ({ dependencies });

describe('explainNothingReady', () => {
	it('tells an empty tag from a finished one', () => {
		expect(explainNothingReady([])).toEqual({ reason: 'empty' });
		expect(
			explainNothingReady([task('1', 'done'), task('2', 'cancelled')])
		).toEqual({ reason: 'complete' });
	});

	it('names the task in review and everything that waits on it', () => {
		expect(
			explainNothingReady([
				task('1', 'review'),
				task('2', 'pending', on('1')),
				task('3', 'pending', on('2'))
			])
		).toEqual({
			reason: 'waiting',
			blocker: {
				id: '1',
				status: 'review',
				kind: 'review',
				waiting: ['2', '3']
			}
		});
	});

	it.each(['blocked', 'deferred'])('names a %s task', (status) => {
		expect(
			explainNothingReady([task('1', status), task('2', 'pending', on('1'))])
		).toMatchObject({
			blocker: { id: '1', status, kind: 'stalled', waiting: ['2'] }
		});
	});

	it('names a task that holds others up before one that holds up nothing', () => {
		expect(
			explainNothingReady([
				task('1', 'review'),
				task('2', 'blocked'),
				task('3', 'pending', on('2'))
			])
		).toMatchObject({ blocker: { id: '2' } });
	});

	it('names a missing dependency, a cycle and the holder of a claim', () => {
		expect(explainNothingReady([task('1', 'pending', on('9'))])).toMatchObject({
			blocker: { id: '9', kind: 'missing', waiting: ['1'] }
		});
		expect(
			explainNothingReady([
				task('1', 'pending', on('2')),
				task('2', 'pending', on('1'))
			])
		).toMatchObject({
			blocker: { kind: 'cycle', cycle: expect.arrayContaining(['1', '2']) }
		});
		expect(
			explainNothingReady([
				task('1', 'in-progress', { metadata: { claimedBy: 'ana' } })
			])
		).toEqual({
			reason: 'waiting',
			blocker: {
				id: '1',
				status: 'in-progress',
				kind: 'in-progress',
				claimedBy: 'ana',
				waiting: []
			}
		});
	});

	it('names an open subtask of a finished task, which next never offers', () => {
		expect(
			explainNothingReady([
				task('1', 'done', { subtasks: [{ id: 1, status: 'pending' }] })
			])
		).toMatchObject({ blocker: { id: '1.1', status: 'pending' } });
	});
});
