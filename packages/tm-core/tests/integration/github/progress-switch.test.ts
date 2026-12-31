/**
 * @fileoverview `github progress on|off`, `github status` and
 * `github push --flush-only` (#1228). Real FileStorage + TasksDomain on a
 * temp dir; GitHub is an in-memory fake.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../../src/common/types/index.js';
import { GitHubTracker } from '../../../src/modules/github/adapters/github-tracker.js';
import { GitLabTracker } from '../../../src/modules/github/adapters/gitlab-tracker.js';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { FakeGitHub, makeTask, REPO } from './fake-github.js';

describe('github progress on|off', () => {
	let projectDir: string;
	let tmCore: TmCore;
	let github: FakeGitHub;
	let domain: GitHubDomain;

	const file = (name: string) =>
		fs.readFileSync(path.join(projectDir, name), 'utf8');
	const tasksJson = () => JSON.parse(file('.taskgraph/tasks/tasks.json'));
	const config = () => JSON.parse(file('.taskgraph/config.json'));
	const readTask = async (id: string) =>
		(await tmCore.tasks.get(id, 'master')).task as Task;

	/** A core and domain in the mode config.json names, as a new process has */
	async function open(login: string | null = 'octocat') {
		await tmCore?.close();
		tmCore = await createTmCore({ projectPath: projectDir });
		const mode = config().github?.progress ?? 'file';
		domain = new GitHubDomain(projectDir, {
			tracker: new GitHubTracker(projectDir, () => github),
			getActiveTag: () => 'master',
			getProgressMode: () => mode
		});
		domain.setTasksDomain(tmCore.tasks);
		vi.spyOn(domain, 'resolveRepo').mockResolvedValue(REPO);
		vi.spyOn(domain, 'currentLogin').mockResolvedValue(login);
	}

	/** Tasks 1 and 2 pushed in mode 'file', task 1 assigned, 3 unpushed */
	async function setup() {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-gh-switch-'));
		fs.mkdirSync(path.join(projectDir, '.taskgraph', 'tasks'), {
			recursive: true
		});
		fs.writeFileSync(path.join(projectDir, '.taskgraph', 'config.json'), '{}');
		fs.writeFileSync(path.join(projectDir, '.gitignore'), 'node_modules/');
		await seedTasks(
			new FileStorage(projectDir),
			[makeTask('1', { assignee: 'octocat' }), makeTask('2')],
			'master'
		);
		github = new FakeGitHub();
		await open();
		await domain.push({ repo: REPO, delayMs: 0 });
		await tmCore.tasks.append([makeTask('3')], 'master');
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await tmCore?.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('refuses to turn on for GitLab and changes nothing', async () => {
		await setup();
		const before = [tasksJson(), config()];
		const gitlab = new GitHubDomain(projectDir, {
			tracker: new GitLabTracker(projectDir, 'gitlab.com', () => github)
		});
		gitlab.setTasksDomain(tmCore.tasks);

		await expect(gitlab.progress.switchTo('github')).rejects.toThrow(
			/progress on GitLab is not supported yet/
		);
		expect([tasksJson(), config()]).toEqual(before);
	});

	it('on then off leaves tasks.json as it was, links and assignees kept', async () => {
		await setup();
		const before = tasksJson();

		const on = await domain.progress.switchTo('github');

		expect(on.changed).toEqual([
			'.gitignore',
			'.taskgraph/config.json',
			'.taskgraph/tasks/tasks.json'
		]);
		expect(on.pullError).toBeUndefined();
		expect(config().github.progress).toBe('github');
		expect(file('.gitignore')).toBe(
			'node_modules/\n.taskgraph/progress.json\n'
		);
		const stripped = tasksJson().master.tasks;
		expect(stripped[0].assignee).toBeUndefined();
		expect(stripped[0].metadata?.github).toBeUndefined();
		expect(stripped[0].status).toBe('pending');
		const cache = JSON.parse(file('.taskgraph/progress.json')).master;
		expect(cache['1']).toMatchObject({
			assignee: 'octocat',
			metadata: { github: { issueNumber: 1 } }
		});
		expect(cache['1'].pending).toBeUndefined();

		// The cache shows them; a re-run changes nothing
		await open();
		expect((await readTask('1')).assignee).toBe('octocat');
		expect((await domain.progress.switchTo('github')).changed).toEqual([]);

		const off = await domain.progress.switchTo('file');

		expect(off.changed).toEqual([
			'.taskgraph/config.json',
			'.taskgraph/tasks/tasks.json'
		]);
		expect(tasksJson()).toEqual(before);
		expect(config().github.progress).toBe('file');
		expect(
			fs.existsSync(path.join(projectDir, '.taskgraph/progress.json'))
		).toBe(true);
		await open();
		expect((await domain.progress.switchTo('file')).changed).toEqual([]);
		expect(tasksJson()).toEqual(before);
	});

	it('refuses on without a GitHub sign-in, and changes nothing', async () => {
		await setup();
		await open(null);
		const before = file('.taskgraph/tasks/tasks.json');

		await expect(domain.progress.switchTo('github')).rejects.toMatchObject({
			hint: expect.stringContaining('gh auth login')
		});

		expect(config().github).toBeUndefined();
		expect(file('.taskgraph/tasks/tasks.json')).toBe(before);
		expect(file('.gitignore')).toBe('node_modules/');
	});

	it('pulls once while turning on, so the cache starts from GitHub', async () => {
		await setup();
		github.issues[1].state = 'closed';

		const on = await domain.progress.switchTo('github');

		expect(on.pulled).toBe(1);
		await open();
		expect((await readTask('2')).status).toBe('done');
	});

	it('counts queued changes in status, and --flush-only sends only them', async () => {
		await setup();
		await domain.progress.switchTo('github');
		await open();
		vi.stubEnv('TASKGRAPH_LOOP_CHILD', '1');
		await tmCore.tasks.updateStatus('1', 'review', 'master', { force: true });
		await tmCore.tasks.updateStatus('3', 'in-progress', 'master', {
			force: true
		});
		await domain.progress.afterChange('master', ['1', '3']);

		expect(await domain.status({ repo: REPO })).toMatchObject({
			progress: 'github',
			queued: 2
		});

		const flushed = await domain.progress.flushCounted();

		expect(flushed).toEqual({ sent: 1, queued: 1 });
		expect(github.issues[0].labels).toContain('taskgraph:status/review');
		// Task 3 has no issue: only a push creates it
		expect(github.issues).toHaveLength(2);
	});

	it('relinks a fresh clone by the issue marker instead of opening a second issue', async () => {
		await setup();
		await domain.progress.switchTo('github');
		github.issues[0].labels = github.issues[0].labels.map((l) =>
			l === 'taskgraph:status/pending' ? 'taskgraph:status/in-progress' : l
		);
		// A teammate's clone: the committed files, no cache, and alice
		// opened the issue, so push's own recovery wouldn't take it
		github.issues[0].author = 'alice';
		github.issues[0].authorAssociation = 'MEMBER';
		fs.rmSync(path.join(projectDir, '.taskgraph/progress.json'));
		await open();

		await domain.push({ repo: REPO, delayMs: 0 });

		expect(github.issues).toHaveLength(3);
		const task = await readTask('1');
		expect(task.status).toBe('in-progress');
		expect(task.metadata?.github).toMatchObject({ issueNumber: 1 });
	});
	it('relinks only issues opened by people with access to the repo, and not on --dry-run', async () => {
		await setup();
		await domain.progress.switchTo('github');
		fs.rmSync(path.join(projectDir, '.taskgraph/progress.json'));
		// An outsider's issue for unpushed task 3: labeled through an issue
		// form, the marker added to the body, closed by its author
		github.issues.push({
			number: 99,
			url: `https://github.com/${REPO}/issues/99`,
			title: 'x',
			body: '<!-- taskgraph:v1 tag=master id=3 -->\nhi',
			labels: ['taskgraph'],
			assignees: [],
			state: 'closed',
			stateReason: 'completed',
			author: 'mallory',
			authorAssociation: 'NONE'
		});
		await open();

		const dry = await domain.push({ repo: REPO, delayMs: 0, dryRun: true });

		expect(dry.plan.steps.map((s) => [s.taskId, s.action])).toEqual([
			['1', 'update'],
			['2', 'update'],
			['3', 'create']
		]);
		expect((await readTask('1')).metadata?.github).toBeUndefined();
		expect((await readTask('3')).status).toBe('pending');

		await domain.push({ repo: REPO, delayMs: 0 });

		const task = await readTask('3');
		expect(task.status).toBe('pending');
		expect(task.metadata?.github).not.toMatchObject({ issueNumber: 99 });
		expect(github.issues.find((i) => i.number === 99)?.title).toBe('x');
	});

	it('relink keeps a status change queued before the first push in a fresh clone', async () => {
		await setup();
		await domain.progress.switchTo('github');
		github.issues[0].author = 'alice';
		github.issues[0].authorAssociation = 'MEMBER';
		fs.rmSync(path.join(projectDir, '.taskgraph/progress.json'));
		await open();
		vi.stubEnv('TASKGRAPH_LOOP_CHILD', '1');
		await tmCore.tasks.updateStatus('1', 'done', 'master', { force: true });
		await domain.progress.afterChange('master', ['1']);

		await domain.push({ repo: REPO, delayMs: 0 });

		expect((await readTask('1')).status).toBe('done');
		expect(github.issues[0].state).toBe('closed');
		expect(await domain.progress.queued()).toBe(0);
	});
	it('does not relink to a task on another branch with the same ID and a different title', async () => {
		await setup();
		await domain.progress.switchTo('github');
		// Alice's task 1 on her branch: same tag and ID, another title
		github.issues[0].title = "[1] Alice's task";
		github.issues[0].author = 'alice';
		github.issues[0].authorAssociation = 'MEMBER';
		fs.rmSync(path.join(projectDir, '.taskgraph/progress.json'));
		await open();

		const dry = await domain.push({ repo: REPO, delayMs: 0, dryRun: true });

		expect(dry.plan.steps.find((s) => s.taskId === '1')?.action).toBe('create');
		await domain.push({ repo: REPO, delayMs: 0 });
		expect(github.issues[0].title).toBe("[1] Alice's task");
		expect((await readTask('1')).metadata?.github).not.toMatchObject({
			issueNumber: 1
		});
	});

	it('a pull does not relink an issue that a task moved to another tag links to (#1285)', async () => {
		await setup();
		await domain.progress.switchTo('github');
		await open();
		await seedTasks(new FileStorage(projectDir), [], 'feature');
		await tmCore.tasks.moveToTag(['1'], 'master', 'feature');
		// Another branch brings a task 1 with the same title back to master
		const data = tasksJson();
		data.master.tasks.push(makeTask('1'));
		fs.writeFileSync(
			path.join(projectDir, '.taskgraph/tasks/tasks.json'),
			JSON.stringify(data)
		);
		await open();

		await domain.pull({ repo: REPO });

		expect((await readTask('1')).metadata?.github).toBeUndefined();
	});

	it('off on a clone with no cache relinks first, so the next push opens no second issue', async () => {
		await setup();
		await domain.progress.switchTo('github');
		github.issues[1].state = 'closed';
		// A teammate's clone, and alice opened the issues: push's own
		// recovery in mode 'file' wouldn't take them
		for (const issue of github.issues) issue.author = 'alice';
		fs.rmSync(path.join(projectDir, '.taskgraph/progress.json'));
		await open();

		await domain.progress.switchTo('file');

		const [one, two] = tasksJson().master.tasks;
		expect(one.metadata.github).toMatchObject({ issueNumber: 1 });
		expect(two.status).toBe('done');
		await open();
		await domain.push({ repo: REPO, delayMs: 0 });
		expect(github.issues).toHaveLength(3);
	});

	it('off changes nothing when its pull fails', async () => {
		await setup();
		await domain.progress.switchTo('github');
		await open();
		const before = file('.taskgraph/tasks/tasks.json');
		vi.spyOn(github, 'listIssues').mockRejectedValue(new Error('offline'));

		await expect(domain.progress.switchTo('file')).rejects.toThrow('offline');

		expect(config().github.progress).toBe('github');
		expect(file('.taskgraph/tasks/tasks.json')).toBe(before);
	});
});
