/**
 * @fileoverview Integration tests for push syncing dependencies as GitHub's
 * native "blocked by" relationships (#1186).
 * Real FileStorage + TasksDomain on a temp dir; GitHub is an in-memory fake.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	ERROR_CODES,
	TaskGraphError
} from '../../../src/common/errors/taskgraph-error.js';
import { GitHubTracker } from '../../../src/modules/github/adapters/github-tracker.js';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { FakeGitHub, makeTask, REPO } from './fake-github.js';

describe('GitHub push - blocked by relationships', () => {
	let projectDir: string;
	let tmCore: TmCore;
	let github: FakeGitHub;
	let domain: GitHubDomain;

	/** Task 2 depends on 1; task 3 on 1 and 2 */
	async function setup() {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-gh-blocked-'));
		const tgDir = path.join(projectDir, '.taskgraph');
		fs.mkdirSync(path.join(tgDir, 'tasks'), { recursive: true });
		fs.writeFileSync(
			path.join(tgDir, 'config.json'),
			JSON.stringify({ models: {} })
		);
		await seedTasks(
			new FileStorage(projectDir),
			[
				makeTask('1'),
				makeTask('2', { dependencies: ['1'] }),
				makeTask('3', { dependencies: ['1', '2'] })
			],
			'master'
		);
		tmCore = await createTmCore({ projectPath: projectDir });
		github = new FakeGitHub();
		domain = new GitHubDomain(projectDir, {
			tracker: new GitHubTracker(projectDir, () => github),
			getActiveTag: () => 'master'
		});
		domain.setTasksDomain(tmCore.tasks);
	}

	const blockers = (n: number) => [...(github.blockedBy.get(`I${n}`) ?? [])];
	const push = (dryRun = false) =>
		domain.push({ repo: REPO, delayMs: 0, dryRun });

	afterEach(async () => {
		await tmCore?.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('adds a blocked-by relationship for each dependency with an issue, and keeps the body text', async () => {
		await setup();

		const result = await push();

		expect(blockers(2)).toEqual(['I1']);
		expect(blockers(3).sort()).toEqual(['I1', 'I2']);
		expect(result.blockedByAdded).toBe(3);
		expect(result.warnings).toEqual([]);
		expect(github.issues[2].body).toContain('Blocked by #1\nBlocked by #2');
	});

	it('writes nothing the second time', async () => {
		await setup();
		await push();
		const writes = github.relationWrites;

		const result = await push();

		expect(result.plan.blockedBy).toEqual([]);
		expect(github.relationWrites).toBe(writes);
	});

	it('removes a dropped dependency but keeps blockers added by hand', async () => {
		await setup();
		await push();
		// Added on GitHub: another repo's issue, and an issue no task is linked to
		github.blockedBy.get('I3')?.add('I_other_repo');
		github.issues.push({ ...github.issues[0], number: 9, title: 'by hand' });
		github.blockedBy.get('I3')?.add('I9');
		await tmCore.tasks.removeDependency('3', '1');

		const result = await push();

		expect(result.blockedByRemoved).toBe(1);
		expect(blockers(3).sort()).toEqual(['I2', 'I9', 'I_other_repo']);
	});

	it('shows the changes in a dry run without writing them', async () => {
		await setup();
		await push();
		await tmCore.tasks.removeDependency('2', '1');
		const writes = github.relationWrites;

		const result = await push(true);

		expect(result.plan.blockedBy).toEqual([
			{ tag: 'master', taskId: '2', issueNumber: 2, add: [], remove: [1] }
		]);
		expect(result.blockedByRemoved).toBe(1);
		expect(github.relationWrites).toBe(writes);
	});

	it('adds relationships to issues that are already up to date', async () => {
		await setup();
		github.noDependencies = true;
		await push();
		github.noDependencies = false;

		const result = await push();

		expect(result.plan.steps.every((s) => s.action === 'skip')).toBe(true);
		expect(result.blockedByAdded).toBe(3);
	});

	it('keeps the issues and links it wrote when a blocked-by write fails, with one warning', async () => {
		await setup();
		github.changeBlockedBy = async () => {
			throw new Error('addBlockedBy failed');
		};

		const result = await push();

		expect(result.created).toBe(3);
		expect(result.blockedByAdded).toBe(0);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toMatch(/addBlockedBy failed/);
		const linked = await tmCore.tasks.list();
		expect(
			linked.tasks.map(
				(t) => (t.metadata?.github as { issueNumber: number }).issueNumber
			)
		).toEqual([1, 2, 3]);
	});

	it('pushes everything else, with one warning, where GitHub has no issue dependencies', async () => {
		await setup();
		github.noDependencies = true;

		const result = await push();

		expect(result.created).toBe(3);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toMatch(/not synced as GitHub "blocked by"/);
		expect(github.relationWrites).toBe(0);
	});

	it('pushes without a warning where the tracker has no "blocked by" links (GitLab Free)', async () => {
		await setup();
		vi.spyOn(github, 'getBlockedBy').mockRejectedValue(
			new TaskGraphError('not supported', ERROR_CODES.NOT_IMPLEMENTED)
		);

		const result = await push();

		expect(result.created).toBe(3);
		expect(result.warnings).toEqual([]);
		expect(github.relationWrites).toBe(0);
	});
});
