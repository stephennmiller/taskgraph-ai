/**
 * @fileoverview Integration tests for push keeping a GitHub Projects (v2)
 * board in step: Status and Priority per issue (#1191).
 * Real FileStorage + TasksDomain on a temp dir; GitHub is an in-memory fake.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectBoard } from '../../../src/modules/github/adapters/github-client.interface.js';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { type TmCore, createTmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { FakeGitHub, REPO, makeTask } from './fake-github.js';

const option = (name: string) => ({ id: `O_${name}`, name });
const board = (): ProjectBoard => ({
	id: 'PVT_1',
	fields: {
		status: {
			id: 'F_status',
			options: ['Ready', 'Blocked', 'In progress', 'In review', 'Done'].map(
				option
			)
		},
		priority: {
			id: 'F_priority',
			options: ['High', 'Medium', 'Low'].map(option)
		}
	}
});

describe('GitHub push - project board', () => {
	let projectDir: string;
	let tmCore: TmCore;
	let github: FakeGitHub;
	let domain: GitHubDomain;
	let project: unknown;

	/** Task 1 high; task 2 depends on 1; task 3 in progress, low */
	async function setup() {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-gh-board-'));
		const tgDir = path.join(projectDir, '.taskgraph');
		fs.mkdirSync(path.join(tgDir, 'tasks'), { recursive: true });
		fs.writeFileSync(
			path.join(tgDir, 'config.json'),
			JSON.stringify({ models: {} })
		);
		await seedTasks(
			new FileStorage(projectDir),
			[
				makeTask('1', { priority: 'high' }),
				makeTask('2', { dependencies: ['1'] }),
				makeTask('3', { status: 'in-progress', priority: 'low' })
			],
			'master'
		);
		tmCore = await createTmCore({ projectPath: projectDir });
		github = new FakeGitHub();
		github.board = board();
		project = { owner: 'acme', number: 1 };
		domain = new GitHubDomain(projectDir, {
			clientFactory: () => github,
			getActiveTag: () => 'master',
			getProject: () => project
		});
		domain.setTasksDomain(tmCore.tasks);
	}

	const push = () => domain.push({ repo: REPO, delayMs: 0 });
	const fields = (n: number) => {
		const { id: _, ...values } = github.items.get(n) ?? { id: '' };
		return values;
	};

	afterEach(async () => {
		await tmCore?.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('adds each new issue to the board, with Blocked for a pending task whose dependency is open', async () => {
		await setup();

		const result = await push();

		expect(fields(1)).toEqual({ status: 'O_Ready', priority: 'O_High' });
		expect(fields(2)).toEqual({ status: 'O_Blocked', priority: 'O_Medium' });
		expect(fields(3)).toEqual({ status: 'O_In progress', priority: 'O_Low' });
		expect(result.project).toEqual({ added: 3, updated: 6, synced: true });
		expect(result.warnings).toEqual([]);
	});

	it('writes nothing to the board the second time', async () => {
		await setup();
		await push();
		const writes = github.boardWrites;

		const result = await push();

		expect(github.boardWrites).toBe(writes);
		expect(result.project).toEqual({ added: 0, updated: 0, synced: true });
	});

	it('moves a task from Blocked to Ready once its dependency is done, and sets only that field', async () => {
		await setup();
		await push();
		await tmCore.tasks.updateStatus('1', 'done', 'master', { force: true });
		const writes = github.boardWrites;

		const result = await push();

		expect(fields(1).status).toBe('O_Done');
		expect(fields(2).status).toBe('O_Ready');
		expect(github.boardWrites - writes).toBe(2);
		expect(result.project).toEqual({ added: 0, updated: 2, synced: true });
	});

	it('adds an existing issue that is not on the board yet', async () => {
		await setup();
		await push();
		github.items.delete(3);

		const result = await push();

		expect(result.plan.steps.every((s) => s.action === 'skip')).toBe(true);
		expect(fields(3)).toEqual({ status: 'O_In progress', priority: 'O_Low' });
		expect(result.project).toEqual({ added: 1, updated: 2, synced: true });
	});

	it('uses option names from config', async () => {
		await setup();
		project = {
			owner: 'acme',
			number: 1,
			status: { options: { 'in-progress': 'in review' } }
		};

		await push();

		// Matched without regard to case
		expect(fields(3).status).toBe('O_In review');
	});

	it('warns once for a missing field and once per unknown option, and sets the rest', async () => {
		await setup();
		github.board = board();
		delete github.board.fields.priority;
		const status = github.board.fields.status;
		if (status)
			status.options = status.options.filter((o) => o.name !== 'Ready');
		// Tasks 1 and 2 both want "Ready"
		await tmCore.tasks.removeDependency('2', '1');

		const result = await push();

		expect(result.created).toBe(3);
		expect(result.warnings).toEqual([
			'project acme/1 has no single-select field "Priority"; push did not set it',
			'project acme/1 field "Status" has no option "Ready"; add it on GitHub or map it in github.project.status.options'
		]);
		expect(fields(1)).toEqual({});
		expect(fields(2)).toEqual({});
		expect(fields(3)).toEqual({ status: 'O_In progress' });
	});

	it.each([
		[
			'the board is not found',
			() => {
				github.board = null;
			},
			/acme\/1 was not found/
		],
		[
			'the token cannot read it',
			() => {
				github.getProject = () =>
					Promise.reject(
						new Error('Your token has not been granted the required scopes')
					);
			},
			/required scopes/
		],
		[
			'the config has no number',
			() => {
				project = { owner: 'acme' };
			},
			/needs an "owner"/
		]
	])(
		'pushes the issues with one warning when %s',
		async (_case, arrange, warning) => {
			await setup();
			arrange();

			const result = await push();

			expect(result.created).toBe(3);
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]).toMatch(warning);
			expect(github.boardWrites).toBe(0);
			// The counts say the board was skipped, not that it was up to date (#1217)
			expect(result.project).toEqual({ added: 0, updated: 0, synced: false });
		}
	);

	it('warns in a dry run when the board cannot be read, and plans no board changes (#1217)', async () => {
		await setup();
		github.board = null;

		const result = await domain.push({ repo: REPO, dryRun: true });

		expect(result.warnings).toEqual([
			expect.stringMatching(
				/Project board not synced: project acme\/1 was not found/
			)
		]);
		expect(result.plan.projectBoard).toBe(true);
		expect(result.plan.project).toBeUndefined();
	});

	it('plans the board changes in a dry run, without writing (#1218)', async () => {
		await setup();
		await push();
		await tmCore.tasks.updateStatus('1', 'done', 'master', { force: true });
		github.items.delete(3);

		const result = await domain.push({ repo: REPO, dryRun: true });

		// Task 1 Done, task 2 Ready; task 3 added with its Status and Priority
		expect(result.plan.project).toEqual({ add: 1, status: 3, priority: 1 });
		expect(github.boardWrites).toBe(6 + 3);
	});

	it('plans no board changes once the board is in step (#1218)', async () => {
		await setup();
		expect((await domain.planPush({ repo: REPO })).project).toEqual({
			add: 3,
			status: 3,
			priority: 3
		});
		await push();

		expect((await domain.planPush({ repo: REPO })).project).toEqual({
			add: 0,
			status: 0,
			priority: 0
		});
	});

	it('reads the board once when push runs the plan planPush returned (#1218)', async () => {
		await setup();
		const reads = vi.spyOn(github, 'getProject');
		const lists = vi.spyOn(github, 'listIssues');

		const plan = await domain.planPush({ repo: REPO });
		const result = await domain.push({ repo: REPO, delayMs: 0 }, plan);

		expect(reads).toHaveBeenCalledTimes(1);
		expect(lists).toHaveBeenCalledTimes(1);
		expect(result.project).toEqual({ added: 3, updated: 6, synced: true });
	});

	it('does not create issues again when another push created them after the plan (#1218)', async () => {
		await setup();
		const plan = await domain.planPush({ repo: REPO });
		// Another push, such as a second terminal, runs while this one waits to confirm
		await push();

		await expect(domain.push({ repo: REPO, delayMs: 0 }, plan)).rejects.toThrow(
			/changed since/
		);
		expect(github.issues).toHaveLength(3);
	});

	it('marks the plan as syncing a board only when one is configured', async () => {
		await setup();
		await push();

		expect((await domain.planPush({ repo: REPO })).projectBoard).toBe(true);
		project = undefined;
		expect(
			(await domain.planPush({ repo: REPO })).projectBoard
		).toBeUndefined();
	});

	it('leaves the board alone without github.project', async () => {
		await setup();
		project = undefined;

		const result = await push();

		expect(result.project).toBeUndefined();
		expect(github.boardWrites).toBe(0);
	});
});
