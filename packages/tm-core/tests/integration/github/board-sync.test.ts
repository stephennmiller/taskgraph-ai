/**
 * @fileoverview Integration tests for syncing against the last sync (#1228):
 * push changes an issue's state or a card only when the task changed since
 * the last push or pull, pull reads a card someone moved, and a done task
 * whose pull request is still open keeps its issue open (#1227).
 * Real FileStorage + TasksDomain on a temp dir; GitHub is an in-memory fake.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Task } from '../../../src/common/types/index.js';
import { GitHubTracker } from '../../../src/modules/github/adapters/github-tracker.js';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import type { GitHubLink } from '../../../src/modules/github/types.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { board, FakeGitHub, makeTask, REPO } from './fake-github.js';

describe('GitHub sync against the last sync', () => {
	let projectDir: string;
	let tmCore: TmCore;
	let github: FakeGitHub;
	let domain: GitHubDomain;
	let project: unknown;

	/** Tasks 1 and 2, pending, pushed to the issues and the board */
	async function setup() {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-gh-sync-'));
		fs.mkdirSync(path.join(projectDir, '.taskgraph', 'tasks'), {
			recursive: true
		});
		await seedTasks(
			new FileStorage(projectDir),
			[makeTask('1'), makeTask('2')],
			'master'
		);
		tmCore = await createTmCore({ projectPath: projectDir });
		github = new FakeGitHub();
		github.board = board();
		project = { owner: 'acme', number: 1 };
		domain = new GitHubDomain(projectDir, {
			tracker: new GitHubTracker(projectDir, () => github),
			getActiveTag: () => 'master',
			getProject: () => project
		});
		domain.setTasksDomain(tmCore.tasks);
		await push();
	}

	const push = () => domain.push({ repo: REPO, delayMs: 0 });
	const pull = () => domain.pull({ repo: REPO });
	const issue = (n: number) =>
		github.issues.find((i) => i.number === n) as FakeGitHub['issues'][0];
	const card = (n: number) => github.items.get(n)?.status;
	const moveCard = (n: number, name: string) => {
		const item = github.items.get(n);
		if (item) item.status = `O_${name}`;
	};
	const readTask = async (id: string) =>
		((await new FileStorage(projectDir).loadTasks('master')) as Task[]).find(
			(t) => String(t.id) === id
		) as Task;
	const linkOf = async (id: string) =>
		(await readTask(id)).metadata?.github as GitHubLink;
	/** Removes the link's board record, as a push before the base saved it */
	const dropBase = (id: string) =>
		tmCore.tasks.modifyTask(
			id,
			(current) => {
				const { board: _, ...github } = current.metadata?.github as GitHubLink;
				return { metadata: { ...current.metadata, github } };
			},
			'master'
		);
	const setStatus = (id: string, status: Task['status']) =>
		tmCore.tasks.updateStatus(id, status, 'master', { force: true });

	afterEach(async () => {
		await tmCore?.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('records the board values push set as the base', async () => {
		await setup();

		expect((await linkOf('1')).board).toEqual({
			status: 'Ready',
			priority: 'Medium'
		});
	});

	it('leaves a card moved on GitHub when the task did not change', async () => {
		await setup();
		moveCard(1, 'In progress');

		const result = await push();

		expect(card(1)).toBe('O_In progress');
		expect(result.project).toEqual({ added: 0, updated: 0, synced: true });
	});

	it('moves the card when the task changed since the last sync', async () => {
		await setup();
		moveCard(1, 'In progress');
		await setStatus('1', 'review');

		await push();

		expect(card(1)).toBe('O_In review');
		expect((await linkOf('1')).board?.status).toBe('In review');
	});

	it('does not reopen an issue closed on GitHub when only the content changed here', async () => {
		await setup();
		issue(1).state = 'closed';
		issue(1).stateReason = 'completed';
		await tmCore.tasks.modifyTask(
			'1',
			() => ({ description: 'Edited' }),
			'master'
		);

		const result = await push();

		expect(result.updated).toBe(1);
		expect(issue(1).body).toContain('Edited');
		expect(issue(1).state).toBe('closed');
		// The base stays, so a pull still brings the close in
		expect((await linkOf('1')).lastPushedStatus).toBe('pending');
		expect((await pull()).plan.steps[0]).toMatchObject({
			action: 'apply',
			to: 'done'
		});
	});

	it('pulls a moved card into the task, then push relabels the issue and leaves the card', async () => {
		await setup();
		moveCard(2, 'In progress');

		const { plan } = await pull();

		expect(plan.steps[1]).toMatchObject({
			action: 'apply',
			to: 'in-progress',
			card: 'In progress',
			issueStatus: 'pending'
		});
		expect((await readTask('2')).status).toBe('in-progress');
		expect((await linkOf('2')).board?.status).toBe('In progress');

		const writes = github.boardWrites;
		await push();

		expect(issue(2).labels).toContain('taskgraph:status/in-progress');
		expect(github.boardWrites).toBe(writes);
	});

	it("lets the issue's change win over a card moved at the same time, and records both", async () => {
		await setup();
		moveCard(1, 'In progress');
		issue(1).state = 'closed';

		await pull();
		await pull();

		expect((await readTask('1')).status).toBe('done');
		expect((await linkOf('1')).board?.status).toBe('In progress');
	});

	it('warns once on pull when the board cannot be read', async () => {
		await setup();
		github.board = null;

		const { plan } = await pull();

		expect(plan.warnings).toEqual([
			expect.stringMatching(/^Project board not read/)
		]);
	});

	it('takes the base of a link saved before it from the last pushed status, so a moved card is pulled, not reverted', async () => {
		await setup();
		await dropBase('1');
		// The board is in step: nothing to write
		expect((await domain.planPush({ repo: REPO })).project).toEqual({
			add: 0,
			status: 0,
			priority: 0
		});
		moveCard(1, 'In progress');

		const pushed = await push();

		expect(card(1)).toBe('O_In progress');
		expect(pushed.project).toEqual({ added: 0, updated: 0, synced: true });

		const { plan } = await pull();

		expect(plan.steps[0]).toMatchObject({
			action: 'apply',
			to: 'in-progress',
			card: 'In progress'
		});
		expect((await linkOf('1')).board?.status).toBe('In progress');

		await push();

		expect(card(1)).toBe('O_In progress');
	});

	describe('a card with an empty field (#1253)', () => {
		const clearCard = (n: number) => {
			const item = github.items.get(n);
			delete item?.status;
			delete item?.priority;
		};

		it('sets it on a link with a base', async () => {
			await setup();
			clearCard(1);

			await push();

			expect(github.items.get(1)).toMatchObject({
				status: 'O_Ready',
				priority: 'O_Medium'
			});
			expect((await linkOf('1')).board).toEqual({
				status: 'Ready',
				priority: 'Medium'
			});
		});

		it('sets it on a link saved before the base', async () => {
			await setup();
			await dropBase('1');
			clearCard(1);

			await push();
			await push();

			expect(github.items.get(1)).toMatchObject({
				status: 'O_Ready',
				priority: 'O_Medium'
			});
		});
	});

	it('does not read a blocked card on a link saved before the base as a move', async () => {
		await setup();
		await tmCore.tasks.modifyTask(
			'2',
			(current) => {
				const { board: _, ...github } = current.metadata?.github as GitHubLink;
				return {
					metadata: { ...current.metadata, github },
					dependencies: ['1']
				};
			},
			'master'
		);
		// What a push before the base wrote for a pending task waiting on another
		moveCard(2, 'Blocked');

		const { plan } = await pull();

		expect(plan.steps[1]).toMatchObject({ action: 'skip' });
		expect((await readTask('2')).status).toBe('pending');
	});

	it('moves a blocked card to Ready on a link saved before the base once its dependency is done (#1236)', async () => {
		await setup();
		await tmCore.tasks.addDependency('2', '1', { tag: 'master' });
		await push();
		expect(card(2)).toBe('O_Blocked');
		await dropBase('2');
		await setStatus('1', 'done');

		const { plan } = await pull();

		expect(plan.steps[1]).toMatchObject({ action: 'skip' });
		expect((await readTask('2')).status).toBe('pending');

		await push();

		expect(card(2)).toBe('O_Ready');
		expect((await linkOf('2')).board?.status).toBe('Ready');
	});

	it('does not read a blocked card as moved on a link saved before the base once its dependency is removed', async () => {
		await setup();
		await tmCore.tasks.addDependency('2', '1', { tag: 'master' });
		await push();
		await dropBase('2');
		await tmCore.tasks.removeDependency('2', '1', { tag: 'master' });

		const { plan } = await pull();

		expect(plan.steps[1]).toMatchObject({ action: 'skip' });

		await push();

		expect(card(2)).toBe('O_Ready');
	});

	describe('a done task whose pull request is still open (#1227)', () => {
		it('keeps the issue open and in review, and says why in the plan', async () => {
			await setup();
			github.closing.set(1, [21, 20]);
			await setStatus('1', 'done');

			const result = await push();

			expect(result.plan.steps[0]).toMatchObject({
				pullRequest: 20,
				reason: '#1 stays open until pull request #20 merges'
			});
			expect(issue(1).state).toBe('open');
			expect(issue(1).labels).toContain('taskgraph:status/review');
			expect(card(1)).toBe('O_In review');
		});

		it('leaves the merged issue closed and moves the card to Done on the next push', async () => {
			await setup();
			github.closing.set(1, [20]);
			await setStatus('1', 'done');
			await push();
			// The merge closes the issue
			github.closing.clear();
			issue(1).state = 'closed';
			issue(1).stateReason = 'completed';

			await push();

			expect(issue(1).state).toBe('closed');
			expect(card(1)).toBe('O_Done');
			expect((await linkOf('1')).lastPushedStatus).toBe('done');
		});

		it('closes the issue as before without a closing pull request', async () => {
			await setup();
			await setStatus('1', 'done');

			await push();

			expect(issue(1).state).toBe('closed');
			expect(card(1)).toBe('O_Done');
		});

		it('closes the issue with a warning when GitHub cannot say', async () => {
			await setup();
			github.getClosingPullRequests = () =>
				Promise.reject(new Error('timeout'));
			await setStatus('1', 'done');

			const result = await push();

			expect(issue(1).state).toBe('closed');
			expect(result.warnings).toEqual([
				expect.stringMatching(/pull requests close issues \(timeout\)/)
			]);
		});
	});

	it.each([
		[1, 'feature'],
		[0, 'main']
	])('warns %i times when pushing from branch %s', async (count, branch) => {
		await setup();
		const git = (...args: string[]) =>
			execFileSync('git', args, { cwd: projectDir });
		git('init', '-q', '-b', branch);
		git(
			'-c',
			'user.name=t',
			'-c',
			'user.email=t@t',
			'commit',
			'-q',
			'--allow-empty',
			'-m',
			'x'
		);

		const { warnings = [] } = await domain.planPush({ repo: REPO });

		expect(warnings).toHaveLength(count);
		if (count) {
			expect(warnings[0]).toBe(
				"Pushing from branch feature, not main: GitHub gets task statuses that aren't merged yet. Push from main once this branch merges"
			);
		}
	});
});
