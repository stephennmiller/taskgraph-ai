import { describe, expect, it } from 'vitest';
import type { Task } from '../../../common/types/index.js';
import type { SyncTask } from '../types.js';
import { findIssueMixup } from './issue-mixup.js';

const task = (
	id: string,
	title: string,
	issueNumber?: number | string
): SyncTask => ({
	tag: 'master',
	task: {
		id,
		title,
		...(issueNumber && {
			metadata: { github: { repo: 'acme/app', issueNumber } }
		})
	} as unknown as Task
});

describe('findIssueMixup', () => {
	it.each([
		['a linked issue', '#12', task('3', 'Fix login', 12)],
		['an issue its title names', '#12', task('3', 'Fix login (#12)')],
		['a Jira key', 'task-12', task('3', 'Fix login', 'TASK-12')]
	])('finds %s of another task', (_, typed, holder) => {
		expect(
			findIssueMixup(['x', `1,${typed}`], [task('12', 'Other'), holder])
		).toMatchObject({ typed, readAs: '12', task: { id: '3' } });
	});

	it.each([
		['a plain number', '12', [task('3', 'Fix login', 12)]],
		['no such issue', '#12', [task('12', 'Other', 40)]],
		['its own issue', '#12', [task('12', 'Same', 12), task('3', 'x', 12)]],
		['a task prefix beside GitHub issues', 'TASK-12', [task('3', 'x', 12)]]
	])('lets %s through', (_, typed, tasks) => {
		expect(findIssueMixup([typed], tasks)).toBeUndefined();
	});
});
