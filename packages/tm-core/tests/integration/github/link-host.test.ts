/**
 * @fileoverview A task's link counts only on the host it was made on: the
 * same project path can exist on GitHub and GitLab. Real FileStorage +
 * TasksDomain on a temp dir; the tracker is an in-memory fake.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '../../../src/common/types/index.js';
import { GitHubTracker } from '../../../src/modules/github/adapters/github-tracker.js';
import { GitLabTracker } from '../../../src/modules/github/adapters/gitlab-tracker.js';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { makeTask } from './fake-github.js';
import { InMemoryGitHub, REPO } from './in-memory-github.js';

describe('links and the host they were made on', () => {
	let projectDir: string;
	let tmCore: TmCore;
	let github: InMemoryGitHub;
	let gitlab: InMemoryGitHub;
	let onGitHub: GitHubDomain;
	let onGitLab: GitHubDomain;
	const scope = { repo: REPO, tag: 'master', delayMs: 0 };

	const link = async () => {
		const [task] = (await new FileStorage(projectDir).loadTasks(
			'master'
		)) as Task[];
		return task.metadata?.github;
	};

	beforeEach(async () => {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-link-host-'));
		const tgDir = path.join(projectDir, '.taskgraph');
		fs.mkdirSync(path.join(tgDir, 'tasks'), { recursive: true });
		fs.writeFileSync(path.join(tgDir, 'config.json'), '{}');
		await seedTasks(new FileStorage(projectDir), [makeTask('1')], 'master');
		tmCore = await createTmCore({ projectPath: projectDir });
		github = new InMemoryGitHub();
		gitlab = new InMemoryGitHub();
		onGitHub = new GitHubDomain(projectDir, {
			tracker: new GitHubTracker(projectDir, () => github)
		});
		onGitLab = new GitHubDomain(projectDir, {
			tracker: new GitLabTracker(projectDir, 'gitlab.com', () => gitlab)
		});
		onGitHub.setTasksDomain(tmCore.tasks);
		onGitLab.setTasksDomain(tmCore.tasks);

		// Task 1 is linked to issue 1 on GitHub; GitLab's issue 1 is someone's
		await onGitHub.push(scope);
		await gitlab.createIssue({
			title: 'Customer outage report',
			body: 'important text',
			labels: ['taskgraph']
		});
	});

	afterEach(async () => {
		await tmCore?.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('push opens a new issue instead of overwriting the one with that number', async () => {
		const before = structuredClone(gitlab.issues[0]);

		const result = await onGitLab.push(scope);

		expect(result).toMatchObject({ created: 1, updated: 0 });
		expect(gitlab.issues[0]).toEqual(before);
		expect(await link()).toMatchObject({ host: 'gitlab.com', issueNumber: 2 });
		// Linked here now: a second push has nothing to do
		expect(await onGitLab.push(scope)).toMatchObject({
			created: 0,
			updated: 0
		});
		expect((await onGitHub.status({ repo: REPO })).linkedTasks).toBe(0);
	});

	it('pull does not take that issue for the task', async () => {
		gitlab.issues[0].state = 'closed';

		const { plan, applied } = await onGitLab.pull(scope);

		expect(applied).toBe(0);
		expect(plan.steps[0].reason).toBe('not linked, push first');
	});

	it('progress mode left on after a move to GitLab says to turn it off', async () => {
		const domain = new GitHubDomain(projectDir, {
			tracker: new GitLabTracker(projectDir, 'gitlab.com', () => gitlab),
			getProgressMode: () => 'github'
		});
		domain.setTasksDomain(tmCore.tasks);

		await expect(domain.push(scope)).rejects.toThrow(
			/doesn't work with GitLab: task status stays in this clone/
		);
		await expect(domain.import(scope)).rejects.toThrow(/doesn't work/);
		await expect(domain.progress.flushCounted()).rejects.toThrow(
			/doesn't work/
		);
		expect(await domain.progress.afterChange('master', ['1'])).toMatchObject({
			githubSync: 'queued',
			reason: expect.stringContaining("doesn't work with GitLab")
		});
		expect(gitlab.issues).toHaveLength(1);
	});

	it('unlink still forgets a link made on the other host', async () => {
		expect(await onGitLab.unlink('1')).toMatchObject({ issueNumber: 1 });
		expect(await link()).toBeUndefined();
	});

	it('GitHub links keep the shape older versions read', async () => {
		expect(await link()).not.toHaveProperty('host');
	});
});
