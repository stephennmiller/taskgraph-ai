/**
 * @fileoverview Integration tests for the one-way GitHub push.
 * Real FileStorage + TasksDomain on a temp dir; GitHub is an in-memory fake.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../../src/common/types/index.js';
import { GitHubTracker } from '../../../src/modules/github/adapters/github-tracker.js';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import type { RemoteIssue } from '../../../src/modules/github/types.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { makeTask } from './fake-github.js';
import { InMemoryGitHub, REPO } from './in-memory-github.js';

const milestoneOf = (issue: RemoteIssue) =>
	(issue as RemoteIssue & { milestone?: number }).milestone;
const typeOf = (issue: RemoteIssue) =>
	(issue as RemoteIssue & { type?: string }).type;

describe('GitHub push - integration', () => {
	let projectDir: string;
	let tmCore: TmCore;
	let github: InMemoryGitHub;
	let domain: GitHubDomain;

	const readTasks = () =>
		new FileStorage(projectDir).loadTasks('master') as Promise<Task[]>;

	async function setup(
		tasks: Task[],
		milestones?: ReadonlyMap<string, string>,
		issueTypes?: ReadonlyMap<string, string>
	) {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-github-push-'));
		const tgDir = path.join(projectDir, '.taskgraph');
		fs.mkdirSync(path.join(tgDir, 'tasks'), { recursive: true });
		fs.writeFileSync(
			path.join(tgDir, 'config.json'),
			JSON.stringify({ models: {} })
		);
		await seedTasks(new FileStorage(projectDir), tasks, 'master');

		tmCore = await createTmCore({ projectPath: projectDir });
		github = new InMemoryGitHub();
		domain = new GitHubDomain(projectDir, {
			tracker: new GitHubTracker(projectDir, () => github),
			getMilestones: milestones && (() => milestones),
			getIssueTypes: issueTypes && (() => issueTypes),
			now: () => new Date('2026-01-01T00:00:00.000Z')
		});
		domain.setTasksDomain(tmCore.tasks);
	}

	const push = (extra = {}) =>
		domain.push({ repo: REPO, tag: 'master', delayMs: 0, ...extra });

	beforeEach(() => {
		github = new InMemoryGitHub();
	});

	afterEach(async () => {
		await tmCore?.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	// #1148: one 113-character line held both the problem and the fix
	it('says how to name the repo, as a hint, when none is given or detected', async () => {
		await setup([makeTask('1')]);
		const originalPath = process.env.PATH;
		// Signed in, but this folder is no GitHub checkout
		vi.spyOn(GitHubTracker.prototype, 'cliAvailable').mockResolvedValue(true);
		process.env.PATH = projectDir;

		try {
			await expect(
				domain.push({ tag: 'master', dryRun: true })
			).rejects.toThrow(
				expect.objectContaining({
					message: 'No GitHub repository found for this project',
					hint: 'Pass `--repo owner/name`, or run this in a GitHub checkout'
				})
			);
		} finally {
			process.env.PATH = originalPath;
			vi.restoreAllMocks();
		}
	});

	it('creates issues, links them in metadata, and numbers dependencies', async () => {
		await setup([
			makeTask('1'),
			makeTask('2', { dependencies: ['1'] }),
			makeTask('3', { status: 'done' })
		]);

		const result = await push();
		const tasks = await readTasks();
		const link = (id: string) =>
			(tasks.find((t) => t.id === id)?.metadata as any).github;

		expect(result.created).toBe(3);
		expect(link('1')).toMatchObject({ repo: REPO, issueNumber: 1 });
		expect(link('2').issueNumber).toBe(2);
		expect(github.issues[1].body).toContain('Blocked by #1');
		expect(github.issues[2].state).toBe('closed');
		expect(github.issues[2].stateReason).toBe('completed');
	});

	// #1194
	it("puts new issues in the tag's milestone, reading milestones once", async () => {
		await setup(
			[makeTask('1'), makeTask('2')],
			new Map([['master', 'Tidemark v1']])
		);

		const result = await push();

		expect(github.issues.map(milestoneOf)).toEqual([4, 4]);
		expect(github.milestoneLists).toBe(1);
		expect(result.warnings).toEqual([]);
	});

	it('leaves the milestone of an existing issue alone (#1194)', async () => {
		await setup([makeTask('1')], new Map([['master', 'Tidemark v1']]));
		await push();
		Object.assign(github.issues[0], { milestone: 9 });
		await tmCore.tasks.updateStatus('1', 'in-progress', 'master');

		await push();

		expect(milestoneOf(github.issues[0])).toBe(9);
		// Nothing to create, so no lookup
		expect(github.milestoneLists).toBe(1);
	});

	it('warns once and creates issues without a milestone the repo lacks (#1194)', async () => {
		await setup(
			[makeTask('1'), makeTask('2')],
			new Map([['master', 'Missing']])
		);

		const result = await push();

		expect(result.created).toBe(2);
		expect(github.issues.map(milestoneOf)).toEqual([undefined, undefined]);
		expect(result.warnings).toEqual([
			`Milestone "Missing" (github.milestones for tag master) is not in ${REPO}; new issues for that tag have no milestone`
		]);
	});

	it('keeps new issues of deferred and cancelled tasks out of the milestone (#1214)', async () => {
		await setup(
			[
				makeTask('1'),
				makeTask('2', { status: 'deferred' }),
				makeTask('3', { status: 'cancelled' })
			],
			new Map([['master', 'Tidemark v1']])
		);

		await push();

		expect(github.issues.map(milestoneOf)).toEqual([4, undefined, undefined]);
	});

	it('does not read milestones when only deferred tasks get new issues (#1214)', async () => {
		await setup(
			[makeTask('1', { status: 'deferred' })],
			new Map([['master', 'Missing']])
		);

		const result = await push();

		expect(github.milestoneLists).toBe(0);
		expect(result.warnings).toEqual([]);
	});

	// #1215
	it("gives new issues the tag's issue type, in the repo's spelling, and leaves an existing issue's type alone", async () => {
		await setup(
			[makeTask('1'), makeTask('2', { status: 'deferred' })],
			undefined,
			new Map([['master', 'feature']])
		);

		const result = await push();
		Object.assign(github.issues[0], { type: 'Bug' });
		await tmCore.tasks.updateStatus('1', 'in-progress', 'master');
		await push();

		expect(github.issues.map(typeOf)).toEqual(['Bug', 'Feature']);
		expect(github.issueTypeLists).toBe(1);
		expect(result.warnings).toEqual([]);
	});

	it('warns and creates issues without a type the repo does not offer (#1215)', async () => {
		await setup([makeTask('1')], undefined, new Map([['master', 'Epic']]));

		const result = await push();

		expect(result.created).toBe(1);
		expect(typeOf(github.issues[0])).toBeUndefined();
		expect(result.warnings).toEqual([
			`Issue type "Epic" (github.issueTypes for tag master) is not offered by ${REPO}; new issues for that tag are created without it`
		]);
	});

	it('warns and creates issues without a type when the repo has no issue types (#1215)', async () => {
		await setup([makeTask('1')], undefined, new Map([['master', 'Task']]));
		github.issueTypes = new Error('Not Found (404)');

		const result = await push();

		expect(result.created).toBe(1);
		expect(typeOf(github.issues[0])).toBeUndefined();
		expect(result.warnings).toEqual([
			`Could not read the issue types of ${REPO} (Not Found (404)); new issues have no type`
		]);
	});

	it('does not read milestones when none is configured for the tag', async () => {
		await setup([makeTask('1')], new Map([['other', 'Tidemark v1']]));

		await push();

		expect(github.milestoneLists).toBe(0);
		expect(milestoneOf(github.issues[0])).toBeUndefined();
	});

	it('makes zero writes on a second push with no changes', async () => {
		await setup([makeTask('1'), makeTask('2', { dependencies: ['1'] })]);
		await push();
		const writesAfterFirst = github.writes;

		const second = await push();

		expect(github.writes).toBe(writesAfterFirst);
		expect(second.skipped).toBe(2);
		expect(second.created + second.updated + second.closed).toBe(0);
	});

	it('updates only the issue whose task changed', async () => {
		await setup([makeTask('1'), makeTask('2')]);
		await push();
		await tmCore.tasks.updateStatus('2', 'in-progress', 'master');
		const before = github.writes;

		const result = await push();

		expect(result.updated).toBe(1);
		expect(github.writes).toBe(before + 2); // labels + one update
		expect(github.issues[1].labels).toContain('taskgraph:status/in-progress');
	});

	// #1182
	it('pushes the other tasks when the issue of a changed one was deleted', async () => {
		await setup([makeTask('1'), makeTask('2')]);
		await push();
		github.issues = github.issues.filter((i) => i.number !== 1);
		await tmCore.tasks.updateStatus('1', 'in-progress');
		await tmCore.tasks.updateStatus('2', 'done');

		const failure = await push().catch((error) => error);

		expect(failure.message).toContain('Task 1: Issue #1 was deleted in GitHub');
		expect(failure.message).toContain('The rest of the push is done');
		expect(failure.hint).toContain(
			'`taskgraph issues unlink 1 --tag master`; the next push creates a new one'
		);
		expect(github.issues.map((i) => [i.number, i.state])).toEqual([
			[2, 'closed']
		]);
	});

	it('keeps labels added on GitHub when it updates an issue', async () => {
		await setup([makeTask('1')]);
		await push();
		github.issues[0].labels.push('bug');
		await tmCore.tasks.updateStatus('1', 'in-progress', 'master');

		await push();

		expect(github.issues[0].labels).toContain('bug');
		expect(github.issues[0].labels).toContain('taskgraph:status/in-progress');
		expect(github.issues[0].labels).not.toContain('taskgraph:status/pending');
	});

	it('keeps labels added on GitHub when the taskgraph label was removed', async () => {
		await setup([makeTask('1')]);
		await push();
		github.issues[0].labels = ['bug'];
		await tmCore.tasks.updateStatus('1', 'in-progress', 'master');

		await push();

		expect(github.issues[0].labels).toEqual([
			'taskgraph',
			'taskgraph:priority/medium',
			'taskgraph:status/in-progress',
			'taskgraph:tag/master',
			'bug'
		]);
	});

	// #1181
	it('keeps details in issues pushed with them until told to drop them', async () => {
		await setup([makeTask('1', { details: 'Use bcrypt' })]);
		await push({ includeDetails: true });

		const plain = await push({ dryRun: true });
		expect(plain.skipped).toBe(1);

		await tmCore.tasks.updateStatus('1', 'in-progress', 'master');
		await push();
		expect(github.issues[0].body).toContain('Use bcrypt');

		await push({ includeDetails: false });
		expect(github.issues[0].body).not.toContain('Use bcrypt');
		expect((await push({ dryRun: true })).skipped).toBe(1);
	});

	it('remembers details for an unchanged issue pushed with them before links stored the choice', async () => {
		await setup([makeTask('1', { details: 'Use bcrypt' })]);
		await push({ includeDetails: true });
		// A link saved by a version that did not record includeDetails
		await tmCore.tasks.modifyTask(
			'1',
			(current) => {
				const { includeDetails: _, ...github } = (current.metadata as any)
					.github;
				return { metadata: { ...current.metadata, github } };
			},
			'master'
		);

		await push({ includeDetails: true });
		await tmCore.tasks.updateStatus('1', 'in-progress', 'master');
		await push();

		expect(github.issues[0].body).toContain('Use bcrypt');
	});

	it('leaves no duplicates after a crash mid-run and keeps saved links', async () => {
		await setup([makeTask('1'), makeTask('2'), makeTask('3')]);
		github.failCreateOn = 3;

		await expect(push()).rejects.toThrow('network down');
		const afterCrash = await readTasks();
		expect(afterCrash.filter((t) => t.metadata?.github)).toHaveLength(2);
		expect(github.issues).toHaveLength(2);

		github.failCreateOn = undefined;
		const rerun = await push();

		expect(rerun.created).toBe(1);
		expect(github.issues).toHaveLength(3);
		expect(new Set(github.issues.map((i) => i.title)).size).toBe(3);
		expect((await readTasks()).every((t) => t.metadata?.github)).toBe(true);
	});

	it('recovers a lost link from the marker instead of duplicating', async () => {
		await setup([makeTask('1')]);
		await push();
		await tmCore.tasks.modifyTask('1', () => ({ metadata: {} }), 'master');

		const rerun = await push();

		expect(rerun.created).toBe(0);
		expect(github.issues).toHaveLength(1);
		expect(((await readTasks())[0].metadata as any).github.issueNumber).toBe(1);
	});

	it('keeps a done task done when a push stops before closing its new issue (#1041)', async () => {
		await setup([makeTask('1', { status: 'done' })]);
		github.failUpdates = true;

		await expect(push()).rejects.toThrow('secondary rate limit');
		expect(github.issues[0].state).toBe('open');
		const pulled = await domain.pull({ repo: REPO, tag: 'master' });

		expect(pulled.applied).toBe(0);
		expect((await readTasks())[0].status).toBe('done');

		github.failUpdates = false;
		await push();

		expect(github.issues[0].state).toBe('closed');
		expect(((await readTasks())[0].metadata as any).github).toMatchObject({
			lastPushedStatus: 'done'
		});
	});

	it('keeps a recovered link at the status its issue holds when the push stops (#1041)', async () => {
		await setup([makeTask('1')]);
		await push();
		await tmCore.tasks.modifyTask(
			'1',
			() => ({ status: 'done', metadata: {} }),
			'master'
		);
		github.failUpdates = true;

		await expect(push()).rejects.toThrow('secondary rate limit');
		const pulled = await domain.pull({ repo: REPO, tag: 'master' });

		expect(pulled.applied).toBe(0);
		expect((await readTasks())[0].status).toBe('done');
	});

	it('leaves an issue opened by another account alone when relinking', async () => {
		await setup([makeTask('1')]);
		await push();
		await tmCore.tasks.modifyTask('1', () => ({ metadata: {} }), 'master');
		github.issues[0].author = 'someone-else';
		const before = { ...github.issues[0] };

		const rerun = await push();

		expect(rerun.created).toBe(1);
		expect(github.issues[0]).toEqual(before);
		expect(((await readTasks())[0].metadata as any).github.issueNumber).toBe(2);
	});

	it('still pushes, without relinking, when the signed-in account cannot be read', async () => {
		await setup([makeTask('1')]);
		await push();
		await tmCore.tasks.modifyTask('1', () => ({ metadata: {} }), 'master');
		github.getViewer = () =>
			Promise.reject(
				new Error(
					'GitHub request GET user failed (403): Resource not accessible by integration'
				)
			);

		const rerun = await push();

		expect(rerun.created).toBe(1);
		expect(((await readTasks())[0].metadata as any).github.issueNumber).toBe(2);
	});

	it('stops instead of duplicating issues when the account lookup fails otherwise (#860)', async () => {
		await setup([makeTask('1')]);
		await push();
		await tmCore.tasks.modifyTask('1', () => ({ metadata: {} }), 'master');
		github.getViewer = () =>
			Promise.reject(new Error('gh api user timed out after 60s'));

		await expect(push()).rejects.toThrow('timed out');
		expect(github.issues).toHaveLength(1);
	});

	it('stops instead of duplicating issues when the account lookup is rate limited (#860)', async () => {
		await setup([makeTask('1')]);
		await push();
		await tmCore.tasks.modifyTask('1', () => ({ metadata: {} }), 'master');
		github.getViewer = () =>
			Promise.reject(
				new Error(
					'GitHub request GET user failed (403): API rate limit exceeded for user ID 1.'
				)
			);

		await expect(push()).rejects.toThrow('rate limit');
		expect(github.issues).toHaveLength(1);
	});

	describe('after the repository is renamed (#1213)', () => {
		const OLD = 'acme/old-name';
		const storedLink = async () =>
			((await readTasks())[0].metadata as any).github;

		async function pushedUnderOldName() {
			await setup([makeTask('1')]);
			await push();
			await tmCore.tasks.modifyTask(
				'1',
				(current) => ({
					metadata: {
						github: {
							...(current.metadata as any).github,
							repo: OLD,
							url: `https://github.com/${OLD}/issues/1`
						}
					}
				}),
				'master'
			);
			// Run by a collaborator, whose account opened none of the issues
			github.getViewer = async () => 'someone-else';
		}

		it('keeps the stored link and saves the new name without updating the issue', async () => {
			await pushedUnderOldName();
			const before = github.writes;

			const result = await push();

			expect(result.plan.steps).toEqual([
				expect.objectContaining({ action: 'skip', issueNumber: 1 })
			]);
			expect(github.writes).toBe(before);
			expect(github.issues).toHaveLength(1);
			expect(await storedLink()).toMatchObject({
				repo: REPO,
				url: `https://github.com/${REPO}/issues/1`
			});
		});

		it('saves nothing on a dry run', async () => {
			await pushedUnderOldName();

			const result = await push({ dryRun: true });

			expect(result.plan.steps[0].action).toBe('skip');
			expect((await storedLink()).repo).toBe(OLD);
		});

		it('treats the old name as another repo when GitHub cannot be asked', async () => {
			await pushedUnderOldName();
			github.getRepo = () => Promise.reject(new Error('network down'));

			const result = await push({ dryRun: true });

			expect(result.plan.steps[0].action).toBe('create');
		});
	});

	it('keeps a claim made while the issue was being created (#655)', async () => {
		await setup([makeTask('1', { metadata: { source: 'prd' } })]);
		github.duringCreate = () =>
			tmCore.tasks.claimNext({ tag: 'master', claimant: 'session-b' });

		await push();

		const [task] = await readTasks();
		expect(task.status).toBe('in-progress');
		expect(task.metadata).toMatchObject({
			source: 'prd',
			claimedBy: 'session-b',
			github: { issueNumber: 1 }
		});
	});

	it('does not touch metadata keys that belong to the user', async () => {
		await setup([makeTask('1', { metadata: { jira: 'ABC-1' } })]);

		await push();

		expect(((await readTasks())[0].metadata as any).jira).toBe('ABC-1');
	});

	it('writes nothing on a dry run, neither to GitHub nor to tasks', async () => {
		await setup([makeTask('1'), makeTask('2')]);
		const tasksFile = path.join(
			projectDir,
			'.taskgraph',
			'tasks',
			'tasks.json'
		);
		const before = fs.readFileSync(tasksFile, 'utf8');

		const result = await push({ dryRun: true });

		expect(result.dryRun).toBe(true);
		expect(result.plan.steps.map((s) => s.action)).toEqual([
			'create',
			'create'
		]);
		expect(github.writes).toBe(0);
		expect(fs.readFileSync(tasksFile, 'utf8')).toBe(before);
	});
});
