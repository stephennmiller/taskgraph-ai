/**
 * @fileoverview `github.progress: "github"` writes status straight to GitHub
 * (#1228): set-status and `next --claim` write the issue and the board card
 * and leave tasks.json alone, pull fills only the local cache, a change
 * GitHub didn't get waits in the outbox for the next push, and a loop run's
 * changes wait for its end.
 * Real FileStorage + TasksDomain on a temp dir; GitHub is an in-memory fake.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../../src/common/types/index.js';
import { GitHubTracker } from '../../../src/modules/github/adapters/github-tracker.js';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import type { GitHubLink } from '../../../src/modules/github/types.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { board, FakeGitHub, makeTask, REPO } from './fake-github.js';

describe('github.progress "github"', () => {
	let projectDir: string;
	let tmCore: TmCore;
	let github: FakeGitHub;
	let domain: GitHubDomain;
	let tasksJson: string;

	const tasksFile = () =>
		fs.readFileSync(
			path.join(projectDir, '.taskgraph', 'tasks', 'tasks.json'),
			'utf8'
		);
	const cache = () =>
		JSON.parse(
			fs.readFileSync(
				path.join(projectDir, '.taskgraph', 'progress.json'),
				'utf8'
			)
		).master;
	const issue = (n: number) =>
		github.issues.find((i) => i.number === n) as FakeGitHub['issues'][0];
	const card = (n: number) => github.items.get(n)?.status;
	const readTask = async (id: string) =>
		(await tmCore.tasks.get(id, 'master')).task as Task;
	const linkOf = async (id: string) =>
		(await readTask(id)).metadata?.github as GitHubLink;
	const setStatus = async (id: string, status: Task['status']) => {
		await tmCore.tasks.updateStatus(id, status, 'master', { force: true });
		return domain.progress.afterChange('master', [id]);
	};
	const push = () => domain.push({ repo: REPO, delayMs: 0 });

	/** Tasks 1 to 3 in mode 'github', 1 and 2 pushed to issues and the board */
	async function setup(seed = [makeTask('1'), makeTask('2')]) {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-gh-progress-'));
		fs.mkdirSync(path.join(projectDir, '.taskgraph', 'tasks'), {
			recursive: true
		});
		fs.writeFileSync(
			path.join(projectDir, '.taskgraph', 'config.json'),
			JSON.stringify({ github: { progress: 'github' } })
		);
		await seedTasks(new FileStorage(projectDir), seed, 'master');
		tmCore = await createTmCore({ projectPath: projectDir });
		github = new FakeGitHub();
		github.board = board();
		domain = new GitHubDomain(projectDir, {
			tracker: new GitHubTracker(projectDir, () => github),
			getActiveTag: () => 'master',
			getProject: () => ({ owner: 'acme', number: 1 }),
			getProgressMode: () => 'github'
		});
		domain.setTasksDomain(tmCore.tasks);
		vi.spyOn(domain, 'resolveRepo').mockResolvedValue(REPO);
		vi.spyOn(domain, 'currentLogin').mockResolvedValue('octocat');
		await push();
		tasksJson = tasksFile();
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await tmCore?.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('writes set-status to the issue and the card, and leaves tasks.json byte-identical', async () => {
		await setup();

		const result = await setStatus('1', 'in-progress');

		expect(result).toEqual({ githubSync: 'written' });
		expect(issue(1).labels).toContain('taskgraph:status/in-progress');
		expect(card(1)).toBe('O_In progress');
		expect(await linkOf('1')).toMatchObject({
			lastPushedStatus: 'in-progress',
			board: { status: 'In progress' }
		});
		expect(cache()['1'].pending).toBeUndefined();
		expect(tasksFile()).toBe(tasksJson);
	});

	it('keeps a done issue open in review while its pull request is open (#1227)', async () => {
		await setup();
		github.closing.set(1, [9]);

		await setStatus('1', 'done');

		expect(issue(1).state).toBe('open');
		expect(issue(1).labels).toContain('taskgraph:status/review');
		expect(card(1)).toBe('O_In review');
		expect((await readTask('1')).status).toBe('done');
	});

	it('closes the issue of a done task', async () => {
		await setup();

		await setStatus('2', 'done');

		expect(issue(2)).toMatchObject({
			state: 'closed',
			stateReason: 'completed'
		});
		expect(card(2)).toBe('O_Done');
	});

	it('keeps a change GitHub did not get in the outbox, and the next push sends it', async () => {
		await setup();
		const getIssue = vi
			.spyOn(github, 'getIssue')
			.mockRejectedValue(new Error('GitHub API error (503)'));

		const result = await setStatus('1', 'review');

		expect(result).toEqual({
			githubSync: 'queued',
			reason: 'GitHub API error (503)'
		});
		expect(cache()['1']).toMatchObject({ status: 'review', pending: true });
		expect(issue(1).labels).toContain('taskgraph:status/pending');

		getIssue.mockRestore();
		await push();

		expect(issue(1).labels).toContain('taskgraph:status/review');
		expect(card(1)).toBe('O_In review');
		expect(cache()['1'].pending).toBeUndefined();
		expect(tasksFile()).toBe(tasksJson);
	});

	it('queues a task with no issue until push creates it', async () => {
		await setup();
		await tmCore.tasks.append([makeTask('3')], 'master');

		expect(await setStatus('3', 'in-progress')).toEqual({
			githubSync: 'queued'
		});

		await push();

		expect(issue(3).labels).toContain('taskgraph:status/in-progress');
		expect(cache()['3'].pending).toBeUndefined();
	});

	it('pushes every tag when the outbox holds a tag gone from tasks.json', async () => {
		await setup();
		await setStatus('1', 'review');
		const file = path.join(projectDir, '.taskgraph', 'progress.json');
		// Renamed in another clone: tasks.json came through git, progress.json didn't
		const data = JSON.parse(fs.readFileSync(file, 'utf8'));
		data.gone = { '1': { status: 'done', pending: true } };
		fs.writeFileSync(file, JSON.stringify(data));
		await tmCore.tasks.modifyTask('2', () => ({ assignee: 'mona' }), 'master');

		await domain.push({ repo: REPO, delayMs: 0, allTags: true });

		expect(issue(2).assignees).toEqual(['mona']);
		expect(cache()['2'].pending).toBeUndefined();
	});

	it('sends the outbox when planning a push that has nothing else to write', async () => {
		await setup();
		vi.spyOn(github, 'getIssue').mockRejectedValueOnce(new Error('(503)'));
		await setStatus('1', 'review');

		// What `github push` runs: a plan with no writes is pushed as a dry run
		const plan = await domain.planPush({ repo: REPO, delayMs: 0 });
		await domain.push({ repo: REPO, delayMs: 0, dryRun: true }, plan);

		expect(issue(1).labels).toContain('taskgraph:status/review');
		expect(cache()['1'].pending).toBeUndefined();
		expect(await linkOf('1')).toMatchObject({ lastPushedStatus: 'review' });
	});

	it('pulls a closed issue into the cache only, as done', async () => {
		await setup();
		issue(1).state = 'closed';
		issue(1).stateReason = 'completed';

		await domain.pull({ repo: REPO });

		expect((await readTask('1')).status).toBe('done');
		expect(cache()['1'].pending).toBeUndefined();
		expect(tasksFile()).toBe(tasksJson);
	});

	it('never lets a pull overwrite a change still in the outbox', async () => {
		await setup();
		// Queued with the base's own status: only the outbox tells it apart
		await tmCore.tasks.modifyTask('1', () => ({ assignee: 'mona' }), 'master');
		issue(1).state = 'closed';

		const { plan } = await domain.pull({ repo: REPO });

		expect(plan.steps[0]).toMatchObject({ action: 'conflict', to: 'done' });
		expect((await readTask('1')).status).toBe('pending');
		expect(cache()['1'].pending).toBe(true);
	});

	describe('next --claim', () => {
		it('assigns the signed-in user and moves the card to In progress', async () => {
			await setup();

			const { claim, githubSync } = await domain.progress.claimNext();

			expect(claim?.task.id).toBe('1');
			expect(githubSync).toBe('written');
			expect(issue(1).assignees).toEqual(['octocat']);
			expect(issue(1).labels).toContain('taskgraph:status/in-progress');
			expect(card(1)).toBe('O_In progress');
			expect(tasksFile()).toBe(tasksJson);
		});

		it('backs off a task someone else holds on GitHub and claims the next', async () => {
			await setup();
			issue(1).assignees = ['mona'];

			const { claim } = await domain.progress.claimNext();

			expect(claim?.task.id).toBe('2');
			expect(issue(1).assignees).toEqual(['mona']);
			const one = await readTask('1');
			expect(one).toMatchObject({ status: 'pending', assignee: 'mona' });
			expect(one.metadata?.claimedBy).toBeUndefined();
			expect(cache()['1'].pending).toBeUndefined();
		});

		it('never claims a subtask of a task someone else holds, in this run or the next', async () => {
			const sub = {
				id: '1',
				parentId: '1',
				title: 'Sub',
				description: '',
				status: 'pending' as const,
				dependencies: [],
				details: '',
				testStrategy: '',
				priority: 'medium' as const
			};
			await setup([makeTask('1', { subtasks: [sub] }), makeTask('2')]);
			issue(1).assignees = ['mona'];
			issue(1).labels = [
				...issue(1).labels.filter((l) => !l.includes(':status/')),
				'taskgraph:status/in-progress'
			];

			const first = await domain.progress.claimNext();
			const second = await domain.progress.claimNext();

			expect(first.claim?.task.id).toBe('2');
			expect(second.claim).toBeNull();
			const one = await readTask('1');
			expect(one).toMatchObject({ status: 'in-progress', assignee: 'mona' });
			expect(one.subtasks[0].status).toBe('pending');
		});

		it('backs off a task closed on GitHub since the last sync, and leaves its issue closed', async () => {
			await setup();
			issue(1).state = 'closed';
			issue(1).stateReason = 'not_planned';

			const { claim } = await domain.progress.claimNext();

			expect(claim?.task.id).toBe('2');
			expect(issue(1)).toMatchObject({
				state: 'closed',
				stateReason: 'not_planned'
			});
			expect((await readTask('1')).status).toBe('cancelled');
		});

		it('lets the login that sorts first keep a task two people took at once', async () => {
			await setup();
			const add = github.changeAssignees.bind(github);
			vi.spyOn(github, 'changeAssignees').mockImplementation(
				async (n, change, logins) => {
					// Alice assigns herself to issue 1 at the same moment
					if (n === 1 && change === 'add') await add(1, 'add', ['alice']);
					return add(n, change, logins);
				}
			);

			const { claim } = await domain.progress.claimNext();

			expect(claim?.task.id).toBe('2');
			expect(issue(1).assignees).toEqual(['alice']);
			expect((await readTask('1')).assignee).toBe('alice');
		});
	});

	it('leaves a loop session’s changes queued, and the loop’s end sends them', async () => {
		await setup();
		vi.stubEnv('TASKGRAPH_LOOP_CHILD', '1');

		expect(await setStatus('1', 'in-progress')).toEqual({
			githubSync: 'queued'
		});
		expect(issue(1).labels).toContain('taskgraph:status/pending');

		await domain.progress.flush('master');

		expect(issue(1).labels).toContain('taskgraph:status/in-progress');
		expect(cache()['1'].pending).toBeUndefined();
	});

	it('does nothing in mode "file"', async () => {
		await setup();
		const fileMode = new GitHubDomain(projectDir, {
			tracker: new GitHubTracker(projectDir, () => github)
		});

		expect(await fileMode.progress.afterChange('master', ['1'])).toEqual({});
	});
});
