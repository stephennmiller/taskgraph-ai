import { describe, expect, it } from 'vitest';
import {
	formatGitHubQueued,
	formatHeldTasks,
	formatReadyAfterDone,
	formatStatusChanges,
	formatUnfinished
} from './status-change-formatters.js';

// Strip ANSI codes so assertions read like the terminal does
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

describe('formatStatusChanges', () => {
	it('confirms a single change on one line', () => {
		const text = formatStatusChanges([
			{ taskId: '1', oldStatus: 'pending', newStatus: 'in-progress' }
		]);

		expect(plain(text)).toBe('✓ Task 1  ○ pending → ▶ in-progress');
	});

	it('lists several changes under a count, IDs aligned', () => {
		const text = formatStatusChanges([
			{ taskId: '1', oldStatus: 'pending', newStatus: 'done' },
			{ taskId: '1.2', oldStatus: 'in-progress', newStatus: 'done' }
		]);

		expect(plain(text).split('\n')).toEqual([
			'✓ Updated 2 tasks',
			'  1    ○ pending → ✓ done',
			'  1.2  ▶ in-progress → ✓ done'
		]);
	});

	it('says so when the status was already set', () => {
		const text = formatStatusChanges([
			{ taskId: '4', oldStatus: 'done', newStatus: 'done' }
		]);

		expect(plain(text)).toBe('✓ Task 4  ✓ done (unchanged)');
	});
});

describe('formatHeldTasks', () => {
	const change = (taskId: string, claimedBy: string) => ({
		taskId,
		oldStatus: 'in-progress' as const,
		newStatus: 'in-progress' as const,
		heldBy: { claimedBy, claimedAt: new Date(Date.now() - 3e5).toISOString() }
	});

	it('says who has the task, and how to go on', () => {
		const text = formatHeldTasks([
			change('1', '0f8fad5b-d9cb-469f-a165-70867728950e')
		]);

		expect(plain(text).split('\n')).toEqual([
			'Another session is working on task 1 (claimed 5 minutes ago)',
			'Pick another with taskgraph next --claim, or take it over with',
			'taskgraph set-status 1 in-progress --force'
		]);
	});

	it('names a person, keeps the tag and drops control characters', () => {
		const text = plain(
			formatHeldTasks(
				[change('1', 'al\u001b[2Jice'), change('2.1', 'bo')],
				'feat'
			)
		);

		expect(text).toContain('alice is working on task 1 (');
		expect(text).toContain(
			'taskgraph set-status 1,2.1 in-progress --force --tag feat'
		);
	});

	it('is empty when nobody holds a task', () => {
		expect(
			formatHeldTasks([
				{ taskId: '1', oldStatus: 'pending', newStatus: 'in-progress' }
			])
		).toBe('');
	});
});

describe('formatReadyAfterDone', () => {
	it('lists what became ready, IDs aligned, then the next step', () => {
		const text = formatReadyAfterDone(
			[
				{ id: '3', title: 'Write the login page' },
				{ id: '12.1', title: 'Add logout endpoint' }
			],
			80
		);

		expect(plain(text).split('\n')).toEqual([
			'  Ready now  3     Write the login page',
			'             12.1  Add logout endpoint',
			'Next: taskgraph next'
		]);
	});

	it('keeps the tag in the next step for a --tag write', () => {
		expect(plain(formatReadyAfterDone([], 80, 'feat'))).toBe(
			'Next: taskgraph next --tag feat'
		);
		// A tag name that could carry shell syntax gets a placeholder
		expect(plain(formatReadyAfterDone([], 80, 'a;rm -rf'))).toBe(
			'Next: taskgraph next --tag <tag>'
		);
	});

	it('gives only the next step when nothing became ready', () => {
		expect(plain(formatReadyAfterDone([], 80))).toBe('Next: taskgraph next');
	});

	it('cuts a long title to the width and strips escape codes', () => {
		const lines = plain(
			formatReadyAfterDone(
				[{ id: '3', title: `\u001b]0;evil\u0007${'x'.repeat(200)}` }],
				80
			)
		).split('\n');

		expect(lines[0]).toHaveLength(80);
		expect(lines[0]).toMatch(/…$/);
		expect(lines[0]).not.toContain('evil\u0007');
	});
});

describe('formatGitHubQueued', () => {
	it('says the change waits for the next push, and why', () => {
		expect(plain(formatGitHubQueued('offline\u001b[2J')).split('\n')).toEqual([
			'GitHub not updated: offline',
			'Saved locally; the next taskgraph issues push sends it to GitHub'
		]);
		expect(plain(formatGitHubQueued())).not.toContain('not updated');
	});
});

describe('formatUnfinished', () => {
	it.each([
		[['2'], [], 'its dependency 2 is still open'],
		[['2', '3'], [], 'its dependencies 2, 3 are still open'],
		[['2'], ['4.1'], 'its dependency 2 and subtask 4.1 are still open']
	])('names what is open: %j %j', (dependencies, subtasks, text) => {
		expect(
			plain(formatUnfinished([{ taskId: '4', dependencies, subtasks }], 80))
		).toBe(`Task 4 is done, but ${text}`);
	});
});
