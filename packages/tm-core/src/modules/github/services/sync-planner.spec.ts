import { describe, expect, it } from 'vitest';
import type { Task } from '../../../common/types/index.js';
import type { GitHubLink, RemoteIssue, SyncTask } from '../types.js';
import { hashIssue, markerFor, renderIssue } from './issue-renderer.js';
import { otherLinkedRepos, relinkRenamed } from './repo-rename.js';
import { getLink, planSync } from './sync-planner.js';

const REPO = 'acme/app';
const VIEWER = 'octocat';

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
	return {
		id,
		title: `Task ${id}`,
		description: 'desc',
		status: 'pending',
		priority: 'medium',
		dependencies: [],
		details: '',
		testStrategy: '',
		subtasks: [],
		...overrides
	};
}

/** A task already pushed: its link hash matches the current rendering */
function syncedTask(
	id: string,
	number: number,
	overrides: Partial<Task> = {}
): SyncTask {
	const task = makeTask(id, overrides);
	const link: GitHubLink = {
		repo: REPO,
		issueNumber: number,
		url: `https://github.com/${REPO}/issues/${number}`,
		syncedAt: '2026-01-01T00:00:00.000Z',
		lastPushedStatus: task.status,
		bodyHash: hashIssue(renderIssue(task, { tag: 'master' }))
	};
	return { tag: 'master', task: { ...task, metadata: { github: link } } };
}

function remoteIssue(
	number: number,
	body: string,
	overrides: Partial<RemoteIssue> = {}
): RemoteIssue {
	return {
		number,
		url: `https://github.com/${REPO}/issues/${number}`,
		title: 't',
		body,
		labels: ['taskgraph'],
		state: 'open',
		author: VIEWER,
		assignees: [],
		...overrides
	};
}

const plan = (
	tasks: SyncTask[],
	remote: RemoteIssue[] = [],
	extra: Partial<Parameters<typeof planSync>[0]> = {}
) => planSync({ repo: REPO, tasks, remote, viewer: VIEWER, ...extra });

describe('getLink', () => {
	it('ignores links that point at another repo', () => {
		const { task } = syncedTask('1', 5);

		expect(getLink(task, REPO)?.issueNumber).toBe(5);
		expect(getLink(task, 'other/repo')).toBeUndefined();
	});

	// #1213: GitHub names ignore case
	it('takes a link whose repo differs only in case', () => {
		const { task } = syncedTask('1', 5);

		expect(getLink(task, 'Acme/App')?.issueNumber).toBe(5);
	});
});

/** A synced task whose link was saved under `repo` */
function linkedTo(id: string, number: number, repo: string): SyncTask {
	const synced = syncedTask(id, number);
	const link = synced.task.metadata?.github as GitHubLink;
	link.repo = repo;
	link.url = `https://github.com/${repo}/issues/${number}`;
	return synced;
}

// #1213
describe('relinkRenamed', () => {
	it('lists each other repo once, ignoring case and the current one', () => {
		const tasks = [
			linkedTo('1', 1, 'acme/old'),
			linkedTo('2', 2, 'Acme/Old'),
			linkedTo('3', 3, 'ACME/APP'),
			{ tag: 'master', task: makeTask('4') }
		];

		expect(otherLinkedRepos(tasks, REPO)).toEqual(['Acme/Old']);
	});

	it("moves links under the repo's old name to it, and they plan as unchanged", () => {
		const tasks = [linkedTo('1', 1, 'acme/old'), linkedTo('2', 2, 'other/x')];

		const changed = relinkRenamed(tasks, REPO, new Set(['acme/old']));

		expect(changed.map((t) => t.task.id)).toEqual(['1']);
		expect(tasks[0].task.metadata?.github).toMatchObject({
			repo: REPO,
			url: `https://github.com/${REPO}/issues/1`
		});
		expect(plan(tasks).steps.map((s) => s.action)).toEqual(['skip', 'create']);
	});

	it('rewrites the URL whatever the case of its stored repo', () => {
		const tasks = [linkedTo('1', 1, 'acme/old')];
		(tasks[0].task.metadata?.github as GitHubLink).url =
			'https://github.com/Acme/Old/issues/1';

		relinkRenamed(tasks, REPO, new Set(['acme/old']));

		expect((tasks[0].task.metadata?.github as GitHubLink).url).toBe(
			`https://github.com/${REPO}/issues/1`
		);
	});
});

describe('planSync', () => {
	it('creates an issue for a task with no link and no marker match', () => {
		const result = plan([{ tag: 'master', task: makeTask('1') }]);

		expect(result.steps).toEqual([
			expect.objectContaining({ action: 'create', taskId: '1', tag: 'master' })
		]);
	});

	it('skips a linked task whose rendering is unchanged', () => {
		const result = plan([syncedTask('1', 5)]);

		expect(result.steps[0]).toMatchObject({ action: 'skip', issueNumber: 5 });
	});

	it('updates a linked task whose rendering changed', () => {
		const synced = syncedTask('1', 5);
		synced.task.title = 'Renamed';

		const result = plan([synced]);

		expect(result.steps[0]).toMatchObject({ action: 'update', issueNumber: 5 });
	});

	it('recovers a lost link from the hidden marker instead of creating a duplicate', () => {
		const result = plan(
			[{ tag: 'master', task: makeTask('1') }],
			[remoteIssue(9, markerFor('master', '1'))]
		);

		expect(result.steps[0]).toMatchObject({
			action: 'update',
			issueNumber: 9,
			recovered: true
		});
	});

	it('does not relink to an issue with the marker below the first line', () => {
		const result = plan(
			[{ tag: 'master', task: makeTask('1') }],
			[remoteIssue(9, `Notes\n\n${markerFor('master', '1')}`)]
		);

		expect(result.steps[0]).toMatchObject({ action: 'create' });
	});

	it('does not relink to an issue opened by another account', () => {
		const result = plan(
			[{ tag: 'master', task: makeTask('1') }],
			[remoteIssue(9, markerFor('master', '1'), { author: 'someone-else' })]
		);

		expect(result.steps[0]).toMatchObject({ action: 'create' });
	});

	it('does not relink when the pushing account is unknown', () => {
		const result = plan(
			[{ tag: 'master', task: makeTask('1') }],
			[remoteIssue(9, markerFor('master', '1'))],
			{ viewer: undefined }
		);

		expect(result.steps[0]).toMatchObject({ action: 'create' });
	});

	it('keys links by tag, so the same id in two tags stays separate', () => {
		const result = plan(
			[
				{ tag: 'a', task: makeTask('1') },
				{ tag: 'b', task: makeTask('1') }
			],
			[remoteIssue(9, markerFor('a', '1'))]
		);

		expect(result.steps.map((s) => [s.tag, s.action])).toEqual([
			['a', 'update'],
			['b', 'create']
		]);
	});

	it('updates a dependent when the task it depends on is about to be created', () => {
		const dependent = syncedTask('2', 6, { dependencies: ['1'] });

		const result = plan([{ tag: 'master', task: makeTask('1') }, dependent]);

		expect(result.steps.map((s) => s.action)).toEqual(['create', 'update']);
	});

	it('reports issues whose task was deleted as orphans', () => {
		const result = plan(
			[syncedTask('1', 5)],
			[
				remoteIssue(5, markerFor('master', '1')),
				remoteIssue(7, markerFor('master', '2'))
			]
		);

		expect(result.orphans).toEqual([
			expect.objectContaining({ issueNumber: 7, tag: 'master', taskId: '2' })
		]);
		expect(result.steps.some((s) => s.action === 'close')).toBe(false);
	});

	it('adds close steps for orphans when closeOrphans is set', () => {
		const result = plan([], [remoteIssue(7, markerFor('master', '2'))], {
			closeOrphans: true
		});

		expect(result.steps).toEqual([
			expect.objectContaining({ action: 'close', issueNumber: 7 })
		]);
	});

	it('is not an orphan, nor free to relink, when a task elsewhere links to it (#1285)', () => {
		const result = plan(
			// A new task 1, after the first one moved to another tag
			[{ tag: 'master', task: makeTask('1') }],
			[
				remoteIssue(5, markerFor('master', '1')),
				remoteIssue(6, markerFor('master', '2')),
				remoteIssue(7, markerFor('master', '3'))
			],
			{ closeOrphans: true, linkedElsewhere: new Set([5, 6]) }
		);

		expect(result.steps).toEqual([
			expect.objectContaining({ action: 'create', taskId: '1' }),
			expect.objectContaining({ action: 'close', issueNumber: 7 })
		]);
	});

	it('ignores closed issues and other tags outside the pushed scope', () => {
		const result = plan(
			[],
			[
				remoteIssue(7, markerFor('master', '2'), { state: 'closed' }),
				remoteIssue(8, markerFor('other', '1'))
			],
			{ scopeTags: ['master'] }
		);

		expect(result.orphans).toEqual([]);
	});
});
