import { describe, expect, it } from 'vitest';
import { mergeTasksJson } from './merge-tasks-json.js';

type Metadata = Record<string, unknown>;

const file = (status: string, metadata?: Metadata) => ({
	master: {
		tasks: [{ id: '1', title: 'Task', status, ...(metadata && { metadata }) }]
	}
});
const claim = (by: string, minute: number, live = true): Metadata => ({
	claimedBy: by,
	claimedAt: `2026-12-26T10:0${minute}:00.000Z`,
	claimVia: 'set-status',
	...(live && { claimSession: `${minute}@host` })
});
const merge = (...files: ReturnType<typeof file>[]) => {
	const { merged, conflicts } = mergeTasksJson(files[0], files[1], files[2]);
	const [task] = (merged as ReturnType<typeof file>).master.tasks;
	return { task, conflicts };
};

describe('mergeTasksJson: who claimed a task (#1286)', () => {
	it('keeps the later claim whole when both branches started the task', () => {
		const early = file('in-progress', { owner: 'x', ...claim('a', 1) });
		const late = file('in-progress', claim('b', 2));

		for (const [ours, theirs] of [
			[early, late],
			[late, early]
		]) {
			const { task, conflicts } = merge(file('pending'), ours, theirs);

			expect(conflicts).toEqual([]);
			expect(task.metadata).toEqual({ owner: 'x', ...claim('b', 2) });
		}
	});

	it('merges a task both branches finished', () => {
		const { task, conflicts } = merge(
			file('pending'),
			file('done', claim('a', 1, false)),
			file('done', claim('b', 2, false))
		);

		expect(conflicts).toEqual([]);
		expect(task.metadata).toEqual(claim('b', 2, false));
	});

	it('drops the claim when one branch gave the task up', () => {
		const { task, conflicts } = merge(
			file('in-progress', claim('a', 1)),
			file('pending'),
			file('in-progress', claim('b', 2))
		);

		expect(conflicts).toEqual([]);
		expect(task).toEqual({ id: '1', title: 'Task', status: 'pending' });
	});

	it("takes one side's change to the claim as it is", () => {
		const { task } = merge(
			file('in-progress', claim('a', 1)),
			file('in-progress', claim('a', 1)),
			file('done', claim('a', 1, false))
		);

		expect(task.metadata).toEqual(claim('a', 1, false));
	});
});
