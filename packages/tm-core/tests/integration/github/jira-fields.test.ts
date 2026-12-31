/**
 * @fileoverview The rest of a task in Jira (#1312): dependencies as links,
 * priority, assignee, issue type and required fields. Real FileStorage +
 * TasksDomain + JiraTracker; the site is a fake behind `fetch`.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '../../../src/common/types/index.js';
import { JiraTracker } from '../../../src/modules/github/adapters/jira-tracker.js';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { makeTask } from './fake-github.js';
import { EMAIL, FakeJira, TOKEN } from './fake-jira.js';

const JIRA = { site: 'https://acme.atlassian.net', project: 'PROJ' };

describe('Jira fields', () => {
	let projectDir: string;
	let tmCore: TmCore;
	let jira: FakeJira;

	const domainWith = (config = {}, options = {}) => {
		const made = new GitHubDomain(projectDir, {
			tracker: new JiraTracker({ ...JIRA, ...config }, 'taskgraph', {
				env: { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN },
				fetch: jira.fetch,
				sleep: async () => {}
			}),
			getActiveTag: () => 'master',
			...options
		});
		made.setTasksDomain(tmCore.tasks);
		return made;
	};
	const push = (domain = domainWith()) =>
		domain.push({ tag: 'master', delayMs: 0 });
	const pull = () => domainWith().pull({ tag: 'master' });
	const readTask = async (id: string) =>
		((await new FileStorage(projectDir).loadTasks('master')) as Task[]).find(
			(t) => String(t.id) === id
		) as Task;
	const edit = (id: string, fields: Partial<Task>) =>
		tmCore.tasks.modifyTask(id, () => fields, 'master');
	const priorities = () => jira.issues.map((i) => i.fields.priority?.id);
	const assignees = () =>
		jira.issues.map((i) => i.fields.assignee?.accountId ?? null);
	const [JANE, BOB] = new FakeJira().users;

	beforeEach(async () => {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-jira-fields-'));
		const tgDir = path.join(projectDir, '.taskgraph');
		fs.mkdirSync(path.join(tgDir, 'tasks'), { recursive: true });
		fs.writeFileSync(
			path.join(tgDir, 'config.json'),
			JSON.stringify({ jira: JIRA })
		);
		await seedTasks(
			new FileStorage(projectDir),
			[
				makeTask('1', { priority: 'critical' }),
				makeTask('2', { priority: 'low', dependencies: ['1'] }),
				makeTask('3', { dependencies: ['1', '2'] })
			],
			'master'
		);
		tmCore = await createTmCore({ projectPath: projectDir });
		jira = new FakeJira();
	});

	afterEach(async () => {
		await tmCore?.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	describe('dependencies', () => {
		it('links each task to what blocks it, once', async () => {
			expect(await push()).toMatchObject({ blockedByAdded: 3, warnings: [] });
			expect(jira.blocks).toEqual([
				'PROJ-1 > PROJ-2',
				'PROJ-1 > PROJ-3',
				'PROJ-2 > PROJ-3'
			]);

			const { writes } = jira;
			expect(await push()).toMatchObject({ updated: 0, blockedByAdded: 0 });
			expect(jira.writes).toBe(writes);
		});

		it('removes its own link when the dependency goes, and no other', async () => {
			await push();
			jira.link('10002', '10001');
			jira.link('10001', '10003', 'Relates');
			await edit('3', { dependencies: ['2'] });

			expect(await push()).toMatchObject({ blockedByRemoved: 1 });
			expect(jira.blocks).toEqual([
				'PROJ-1 > PROJ-2',
				'PROJ-2 > PROJ-3',
				'PROJ-2 > PROJ-1'
			]);
			expect(jira.links.some((l) => l.type === 'Relates')).toBe(true);
		});

		it('leaves a link someone made for the same dependency when it goes', async () => {
			await edit('2', { dependencies: [] });
			await push();
			jira.link('10001', '10002');
			await edit('2', { dependencies: ['1'] });
			expect(await push()).toMatchObject({ blockedByAdded: 0 });
			await edit('2', { dependencies: [] });

			expect(await push()).toMatchObject({ blockedByRemoved: 0 });
			expect(jira.blocks).toContain('PROJ-1 > PROJ-2');
		});

		it('does not bring back a link someone removed, until the dependency is new again', async () => {
			await push();
			jira.links.shift();
			expect(await push()).toMatchObject({ blockedByAdded: 0 });
			expect(jira.blocks).not.toContain('PROJ-1 > PROJ-2');

			await edit('2', { dependencies: [] });
			await push();
			await edit('2', { dependencies: ['1'] });
			await push();
			expect(jira.blocks).toContain('PROJ-1 > PROJ-2');
		});

		it.each([
			[undefined, 'issue linking is turned off in Jira'],
			[['Relates', 'Gates'], 'Jira has no link type named "Blocks"']
		])('says so in one line with link types %j', async (linkTypes, why) => {
			jira.linkTypes = linkTypes;
			for (const created of [3, 0]) {
				const result = await push();
				expect(result.created).toBe(created);
				expect(result.warnings).toEqual([expect.stringContaining(why)]);
			}
		});
	});

	describe('priority', () => {
		it("sets the project's own on new issues, and a change made here", async () => {
			await push();
			expect(priorities()).toEqual(['Highest', 'Low', 'Medium']);

			await edit('2', { priority: 'high' });
			await push();
			expect(priorities()).toEqual(['Highest', 'High', 'Medium']);
		});

		it('leaves one changed in Jira when another part of the task changes', async () => {
			await push();
			jira.issues[0].fields.priority = { id: 'Lowest' };
			await edit('1', { title: 'Renamed' });
			await push();

			expect(jira.issues[0].fields).toMatchObject({
				summary: '[1] Renamed',
				priority: { id: 'Lowest' }
			});
		});

		it('takes names from config, and says once which one is missing', async () => {
			jira.priorities = ['P0', 'P1', 'P2'];
			const names = { critical: 'p0', medium: 'P1' };
			const { warnings } = await push(domainWith({ priorities: names }));

			expect(priorities()).toEqual(['P0', 'P1', 'P1']);
			expect(warnings).toEqual([
				expect.stringMatching(/Priority low is not set.*P0, P1, P2/)
			]);

			// Following the hint is enough; one changed in Jira stays
			jira.issues[0].fields.priority = { id: 'P2' };
			const all = domainWith({ priorities: { ...names, low: 'P2' } });
			expect(await push(all)).toMatchObject({ updated: 1, warnings: [] });
			expect(priorities()).toEqual(['P2', 'P2', 'P1']);
			expect(await push(all)).toMatchObject({ updated: 0 });
		});

		it('leaves one chosen in Jira while the task had none to send', async () => {
			jira.priorities = ['P0', 'P1', 'P2'];
			await push();
			jira.issues[1].fields.priority = { id: 'P0' };
			const names = { critical: 'P0', medium: 'P1', low: 'P2' };
			const named = () => push(domainWith({ priorities: names }));

			expect(await named()).toMatchObject({ updated: 2, warnings: [] });
			expect(priorities()).toEqual(['P0', 'P0', 'P1']);
			// Only a change made here replaces it
			await edit('2', { title: 'Renamed' });
			await named();
			expect(priorities()[1]).toBe('P0');
			await edit('2', { priority: 'medium' });
			await named();
			expect(priorities()[1]).toBe('P1');
		});

		it('pushes the rest when the screen has no priority', async () => {
			jira.offScreen = ['priority'];
			expect(await push()).toMatchObject({
				created: 3,
				warnings: [expect.stringContaining("doesn't have the field")]
			});
			await edit('2', { priority: 'high', title: 'Renamed' });
			expect((await push()).warnings).toHaveLength(1);
			expect(jira.issues[1].fields.summary).toBe('[2] Renamed');
		});
	});

	describe('assignee', () => {
		it.each(['Bob Ray', 'bob@acme.test', 'bob'])(
			'finds %j, and a pull then settles on the name',
			async (assignee) => {
				await tmCore.tasks.assign('1', assignee, 'master');
				expect((await push()).warnings).toEqual([]);
				expect(assignees()).toEqual(['bob-id', null, null]);

				await pull();
				expect((await readTask('1')).assignee).toBe('bob ray');
				expect(await pull()).toMatchObject({ assigned: 0 });
				const { writes } = jira;
				expect(await push()).toMatchObject({ updated: 0 });
				expect(jira.writes).toBe(writes);
			}
		);

		it('takes one changed in Jira on pull, and never undoes it on push', async () => {
			await tmCore.tasks.assign('1', 'Jane Doe', 'master');
			await push();
			jira.issues[0].fields.assignee = BOB;
			await edit('1', { title: 'Renamed' });
			await push();
			expect(assignees()[0]).toBe('bob-id');

			await pull();
			expect((await readTask('1')).assignee).toBe('bob ray');
		});

		it('hands an issue over, and clears only who it assigned', async () => {
			await tmCore.tasks.assign('1', 'jane doe', 'master');
			await tmCore.tasks.assign('2', EMAIL, 'master');
			await push();
			await tmCore.tasks.assign('1', 'bob ray', 'master');
			await tmCore.tasks.assign('2', '', 'master');
			await push();
			expect(assignees()).toEqual(['bob-id', null, null]);

			jira.issues[0].fields.assignee = JANE;
			await tmCore.tasks.assign('1', '', 'master');
			await push();
			expect(assignees()[0]).toBe('jane-id');
		});

		it.each([undefined, 'jane doe'])(
			'keeps someone set in Jira over a change from %j here, and says so',
			async (before) => {
				if (before) await tmCore.tasks.assign('1', before, 'master');
				await push();
				jira.users.push({
					accountId: 'cy-id',
					displayName: 'Cy Fox',
					emailAddress: 'cy@acme.test'
				});
				jira.issues[0].fields.assignee = jira.users[2];
				await tmCore.tasks.assign('1', 'bob ray', 'master');

				for (let i = 0; i < 2; i++) {
					expect(await push()).toMatchObject({
						updated: 0,
						warnings: [expect.stringMatching(/still assigned to cy fox/)]
					});
				}
				expect(assignees()[0]).toBe('cy-id');
				await tmCore.tasks.assign('1', 'cy fox', 'master');
				expect((await push()).warnings).toEqual([]);
			}
		);

		it("replaces the project's default assignee on a new issue", async () => {
			jira.defaultAssignee = BOB;
			await tmCore.tasks.assign('1', 'jane doe', 'master');
			expect((await push()).warnings).toEqual([]);
			expect(assignees()).toEqual(['jane-id', 'bob-id', 'bob-id']);
		});

		it('pushes the rest when Jira refuses one issue its assignee', async () => {
			jira.unassignable = ['PROJ-1'];
			await tmCore.tasks.assign('1', 'jane doe', 'master');
			await tmCore.tasks.assign('3', 'jane doe', 'master');
			const { warnings, blockedByAdded } = await push();
			expect(warnings).toEqual([
				expect.stringContaining('The assignee of PROJ-1 is unchanged')
			]);
			expect(blockedByAdded).toBe(3);
			expect(assignees()).toEqual([null, null, 'jane-id']);
		});

		it('does not take a login for the start of a name', async () => {
			jira.users.push({
				accountId: 'sam-id',
				displayName: 'Samantha Lee',
				emailAddress: 'slee@acme.test'
			});
			await tmCore.tasks.assign('1', 'sam', 'master');
			expect((await push()).warnings).toHaveLength(1);
			expect(assignees()[0]).toBeNull();
		});

		it('keeps the same person when a task goes from their email to their name', async () => {
			await tmCore.tasks.assign('1', EMAIL, 'master');
			await push();
			await tmCore.tasks.assign('1', 'Jane Doe', 'master');
			await push();
			expect(assignees()[0]).toBe('jane-id');
		});

		it('says in one line who has no single match, and pushes the rest', async () => {
			jira.users.push({ ...BOB, accountId: 'bob-2', displayName: 'Bob Roy' });
			await tmCore.tasks.assign('1', 'octocat', 'master');
			await tmCore.tasks.assign('2', 'bob', 'master');
			await tmCore.tasks.assign('3', 'jane doe', 'master');

			const { created, warnings } = await push();
			expect(created).toBe(3);
			expect(warnings).toEqual([
				expect.stringMatching(
					/octocat \(no one there matches\), bob \(2 people match\)/
				)
			]);
			expect(assignees()).toEqual([null, null, 'jane-id']);
			expect(await pull()).toMatchObject({ assigned: 0 });
			expect(await push()).toMatchObject({ updated: 0 });
		});

		it('pushes the rest without the permission to assign', async () => {
			await tmCore.tasks.assign('1', 'jane doe', 'master');
			await push();
			jira.canAssign = false;
			await tmCore.tasks.assign('1', '', 'master');
			await tmCore.tasks.assign('2', 'bob ray', 'master');

			const { warnings } = await push();
			expect(warnings).toEqual([
				expect.stringContaining("bob ray (you can't assign issues there)"),
				expect.stringContaining('The assignee of PROJ-1 is unchanged')
			]);
		});

		it('knows the signed-in person by the name a claim stores', async () => {
			const domain = domainWith();
			expect(await domain.requireLogin()).toBe('jane doe');
			const { claim } = await domain.progress.claimNext({ tag: 'master' });
			expect(claim?.task.assignee).toBe('jane doe');
		});
	});

	it('gives new issues the type config names for their tag', async () => {
		const getIssueTypes = () => new Map([['master', 'story']]);
		expect((await push(domainWith({}, { getIssueTypes }))).warnings).toEqual(
			[]
		);
		expect(jira.issues.map((i) => i.fields.issuetype?.id)).toEqual([
			'2',
			'2',
			'2'
		]);
	});

	it('names a required field, and sends the value config gives it', async () => {
		jira.required = { customfield_10030: 'Team is required.' };
		const error = await push().then(
			() => expect.unreachable('should have failed'),
			(e) => e as Error & { hint?: string }
		);
		expect(error.message).toContain('customfield_10030: Team is required.');
		expect(error.hint).toContain('"fields": { "customfield_10030"');

		jira.required = { project: 'You cannot create issues in this project.' };
		await expect(push()).rejects.not.toHaveProperty(
			'hint',
			expect.stringContaining('fields')
		);
		jira.required = { customfield_10030: 'Team is required.' };

		const fields = { customfield_10030: { value: 'Web' } };
		expect(await push(domainWith({ fields }))).toMatchObject({ created: 3 });
		expect(jira.issues[0].fields).toMatchObject(fields);
	});
});
