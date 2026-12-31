/**
 * @fileoverview Push, pull, import, status and unlink with a tracker that
 * names issues by key and lacks GitHub's extras. Real FileStorage +
 * TasksDomain on a temp dir; the tracker is an in-memory fake.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '../../../src/common/types/index.js';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import type { GitHubLink } from '../../../src/modules/github/types.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { makeTask } from './fake-github.js';
import { KeyedClient, keyedTracker } from './keyed-tracker.js';

describe('a tracker with string issue keys', () => {
	let projectDir: string;
	let tmCore: TmCore;
	let client: KeyedClient;
	let domain: GitHubDomain;

	const readTask = async (id: string) => {
		const tasks = (await new FileStorage(projectDir).loadTasks(
			'master'
		)) as Task[];
		return tasks.find((t) => String(t.id) === id) as Task;
	};
	const linkOf = async (id: string) =>
		(await readTask(id)).metadata?.github as GitHubLink;
	const push = (extra = {}) =>
		domain.push({ tag: 'master', delayMs: 0, ...extra });
	const domainWith = (options = {}) => {
		const made = new GitHubDomain(projectDir, {
			tracker: keyedTracker(client),
			getActiveTag: () => 'master',
			...options
		});
		made.setTasksDomain(tmCore.tasks);
		return made;
	};

	beforeEach(async () => {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-keyed-'));
		const tgDir = path.join(projectDir, '.taskgraph');
		fs.mkdirSync(path.join(tgDir, 'tasks'), { recursive: true });
		fs.writeFileSync(path.join(tgDir, 'config.json'), '{}');
		await seedTasks(
			new FileStorage(projectDir),
			[makeTask('1'), makeTask('2', { dependencies: ['1'] })],
			'master'
		);
		tmCore = await createTmCore({ projectPath: projectDir });
		client = new KeyedClient();
		domain = domainWith();
	});

	afterEach(async () => {
		await tmCore?.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('push creates issues, saves key and stable ID, and has nothing to do twice', async () => {
		const first = await push();

		expect(first).toMatchObject({ created: 2, warnings: [] });
		expect(await linkOf('2')).toMatchObject({
			repo: 'PROJ',
			host: 'keyed.test',
			issueNumber: 'PROJ-2',
			issueId: '10002'
		});
		expect(client.issues[1].body).toContain('Blocked by PROJ-1');
		expect(client.issues[1].body).not.toContain('<!--');

		const writes = client.writes;
		expect(await push()).toMatchObject({ created: 0, updated: 0, skipped: 2 });
		expect(client.writes).toBe(writes);
	});

	it('push finds a lost link again by the marker the tracker keeps', async () => {
		await push();
		await domain.unlink('1');

		expect(await push()).toMatchObject({ created: 0, updated: 1 });
		expect(await linkOf('1')).toMatchObject({
			issueNumber: 'PROJ-1',
			issueId: '10001'
		});
	});

	it('push closes the issue of a done task, and orphans when asked', async () => {
		await push();
		await tmCore.tasks.updateStatus('1', 'done', 'master');
		await new FileStorage(projectDir).deleteTask('2', 'master');

		const result = await push({ closeOrphans: true });

		expect(result).toMatchObject({ updated: 1, closed: 1, warnings: [] });
		expect(result.orphans[0].issueNumber).toBe('PROJ-2');
		expect(client.issues.map((i) => i.state)).toEqual(['closed', 'closed']);
	});

	it('pull takes a status from the issue', async () => {
		await push();
		client.issues[0].state = 'closed';
		client.issues[0].stateReason = 'completed';

		const result = await domain.pull({ tag: 'master' });

		expect(result).toMatchObject({ applied: 1, conflicts: 0 });
		expect((await readTask('1')).status).toBe('done');
	});

	it('keeps its issues when the project key changes', async () => {
		await push();
		client.renameProject('NEW');
		client.issues[0].state = 'closed';

		// The old key still resolves to the project under its new one
		expect((await domain.pull({ tag: 'master' })).applied).toBe(1);
		await tmCore.tasks.updateStatus('2', 'in-progress', 'master');
		const result = await push();

		expect(result).toMatchObject({ created: 0, orphans: [] });
		expect(client.issues).toHaveLength(2);
		expect(await linkOf('2')).toMatchObject({
			repo: 'NEW',
			issueNumber: 'NEW-2',
			url: 'https://keyed.test/browse/NEW-2',
			issueId: '10002'
		});
	});

	it('keeps its imported issues when the project key changes', async () => {
		await client.createIssue({ title: 'Work', body: 'Text', labels: [] });
		await domain.import({ tag: 'master' });
		client.renameProject('NEW');

		expect(await domain.import({ tag: 'master' })).toMatchObject({
			created: 0,
			skipped: 1
		});
		client.issues[0].state = 'closed';
		client.issues[0].stateReason = 'completed';
		expect((await domain.pull({ tag: 'master' })).applied).toBe(1);
		expect((await readTask('3')).status).toBe('done');
	});

	it.each(['comments/987654', '../../acme%2Fother/issues/5', '', 0, 1.5])(
		'does not take %j in tasks.json for an issue',
		async (issueNumber) => {
			await push();
			await tmCore.tasks.modifyTask(
				'1',
				(current) => ({
					metadata: {
						...current.metadata,
						github: { ...(current.metadata?.github as object), issueNumber }
					}
				}),
				'master'
			);

			// Found by its marker again, not by the value
			const { plan } = await push({ dryRun: true });
			expect(plan.steps[0]).toMatchObject({
				issueNumber: 'PROJ-1',
				recovered: true
			});
		}
	);

	it('a config.json that names no tracker stops sync, not claims or status changes', async () => {
		const broken = new GitHubDomain(projectDir, {
			getTracker: () => 'jra',
			getProgressMode: () => 'github',
			getActiveTag: () => 'master'
		});
		broken.setTasksDomain(tmCore.tasks);

		expect(await broken.currentLogin()).toBeNull();
		expect(await broken.progress.afterChange('master', ['1'])).toMatchObject({
			githubSync: 'queued',
			reason: expect.stringContaining('issues.tracker')
		});
		expect((await broken.progress.claimNext()).claim?.task.id).toBe('1');
		await expect(broken.push({ tag: 'master' })).rejects.toThrow(
			/issues\.tracker/
		);
		await expect(broken.requireLogin()).rejects.toThrow(/issues\.tracker/);
	});

	it('import adds a task per issue, links one titled with its key, and adds nothing twice', async () => {
		await tmCore.tasks.modifyTask(
			'1',
			() => ({ title: 'Old work (PROJ-2)' }),
			'master'
		);
		for (const title of ['New work', 'Old work']) {
			await client.createIssue({ title, body: 'Text', labels: [] });
		}

		const result = await domain.import({ tag: 'master' });

		expect(result).toMatchObject({ created: 1, linked: 1 });
		expect(await linkOf('1')).toMatchObject({
			issueNumber: 'PROJ-2',
			issueId: '10002',
			imported: true
		});
		const added = await readTask('3');
		expect(added.title).toBe('New work (PROJ-1)');
		expect(added.description).toBe('Keyed issue PROJ-1');
		expect(await domain.import({ tag: 'master' })).toMatchObject({
			created: 0,
			linked: 0,
			skipped: 2
		});
	});

	it('status counts links, and unlink forgets one', async () => {
		await push();
		expect(await domain.status()).toMatchObject({
			tracker: 'Keyed',
			repo: 'PROJ',
			linkedTasks: 2
		});

		expect(await domain.unlink('1')).toMatchObject({ issueNumber: 'PROJ-1' });
		expect((await domain.status()).linkedTasks).toBe(1);
	});

	it('says once what a configured feature the tracker lacks was left out', async () => {
		domain = domainWith({
			getMilestones: () => new Map([['master', 'v1']]),
			getIssueTypes: () => new Map([['master', 'Bug']]),
			getProject: () => ({ owner: 'acme', number: 1 })
		});

		const { created, warnings } = await push();

		expect(created).toBe(2);
		expect(warnings).toEqual([
			'Project board not synced: Keyed has no boards',
			'github.milestones not used: Keyed has no milestones',
			expect.stringContaining('Keyed has no issue types')
		]);
	});
});
