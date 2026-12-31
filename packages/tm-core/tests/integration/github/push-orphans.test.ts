/**
 * @fileoverview Integration tests for the orphans a GitHub push finds: open
 * issues no task links to. Real FileStorage + TasksDomain on a temp dir;
 * GitHub is an in-memory fake.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Task } from '../../../src/common/types/index.js';
import { GitHubTracker } from '../../../src/modules/github/adapters/github-tracker.js';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { makeTask } from './fake-github.js';
import { InMemoryGitHub, REPO } from './in-memory-github.js';

describe('GitHub push orphans - integration', () => {
	let projectDir: string;
	let tmCore: TmCore;
	let github: InMemoryGitHub;
	let domain: GitHubDomain;

	const readTasks = () =>
		new FileStorage(projectDir).loadTasks('master') as Promise<Task[]>;

	async function setup(tasks: Task[]) {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-github-orphans-'));
		const tgDir = path.join(projectDir, '.taskgraph');
		fs.mkdirSync(path.join(tgDir, 'tasks'), { recursive: true });
		fs.writeFileSync(path.join(tgDir, 'config.json'), '{}');
		await seedTasks(new FileStorage(projectDir), tasks, 'master');
		tmCore = await createTmCore({ projectPath: projectDir });
		github = new InMemoryGitHub();
		domain = new GitHubDomain(projectDir, {
			tracker: new GitHubTracker(projectDir, () => github)
		});
		domain.setTasksDomain(tmCore.tasks);
	}

	const push = (extra = {}) =>
		domain.push({ repo: REPO, tag: 'master', delayMs: 0, ...extra });

	afterEach(async () => {
		await tmCore?.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('reports orphans and closes them only with closeOrphans', async () => {
		await setup([makeTask('1'), makeTask('2')]);
		await push();
		await new FileStorage(projectDir).deleteTask('2', 'master');

		const report = await push();
		expect(report.orphans.map((o) => o.taskId)).toEqual(['2']);
		expect(github.issues[1].state).toBe('open');

		const closed = await push({ closeOrphans: true });
		expect(closed.closed).toBe(1);
		expect(github.issues[1].state).toBe('closed');
		expect(github.issues[1].stateReason).toBe('not_planned');
	});

	describe('closeOrphans with a task outside the pushed tag (#1285)', () => {
		const stateOf = (number: number) => github.issues[number - 1].state;
		const markerOf = (number: number) =>
			github.issues[number - 1].body.split('\n')[0];

		/** Tasks 1 and 2 pushed from master; feature has its own task 1 */
		const pushed = async () => {
			await setup([makeTask('1'), makeTask('2')]);
			await seedTasks(
				new FileStorage(projectDir),
				[makeTask('1', { title: 'Other' })],
				'feature'
			);
			await push();
		};

		it('leaves the issue of a moved and renumbered task open, and its tag updates it', async () => {
			await pushed();
			await tmCore.tasks.moveToTag(['1'], 'master', 'feature');

			const result = await push({ closeOrphans: true });

			expect(result.orphans).toEqual([]);
			expect(stateOf(1)).toBe('open');
			const pulled = await domain.planPull({ repo: REPO, tag: 'feature' });
			expect(pulled.steps.map((s) => s.action)).toEqual(['skip', 'skip']);

			await push({ tag: 'feature' });
			expect(stateOf(1)).toBe('open');
			expect(markerOf(1)).toBe('<!-- taskgraph:v1 tag=feature id=2 -->');
			// feature's own task 1 got its own issue
			expect(markerOf(3)).toBe('<!-- taskgraph:v1 tag=feature id=1 -->');
		});

		it('leaves the issue of an archived task open', async () => {
			await pushed();
			await tmCore.tasks.updateStatus('1', 'done', 'master');
			await tmCore.tasks.archive({ olderThanDays: 0, tag: 'master' });
			expect((await readTasks()).map((t) => t.id)).toEqual(['2']);

			const result = await push({ closeOrphans: true });

			expect(result.orphans).toEqual([]);
			expect(stateOf(1)).toBe('open');
		});

		it('still closes the issue of a deleted task whose ID another tag uses', async () => {
			await pushed();
			await new FileStorage(projectDir).deleteTask('1', 'master');

			const result = await push({ closeOrphans: true });

			expect(result.closed).toBe(1);
			expect(stateOf(1)).toBe('closed');
			expect(stateOf(2)).toBe('open');
		});
	});
});
