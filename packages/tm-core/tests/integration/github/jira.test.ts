/**
 * @fileoverview Push, pull, import and unlink with Jira Cloud. Real
 * FileStorage + TasksDomain + JiraTracker; the site is a fake behind `fetch`.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '../../../src/common/types/index.js';
import { JiraTracker } from '../../../src/modules/github/adapters/jira-tracker.js';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import type { GitHubLink } from '../../../src/modules/github/types.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { makeTask } from './fake-github.js';
import { EMAIL, FakeJira, TOKEN } from './fake-jira.js';

describe('Jira Cloud', () => {
	let projectDir: string;
	let tmCore: TmCore;
	let jira: FakeJira;
	let waits: number[];
	let env: NodeJS.ProcessEnv;

	const domainWith = (config = {}, labelPrefix = 'taskgraph') => {
		const made = new GitHubDomain(projectDir, {
			tracker: new JiraTracker(
				{ site: 'https://acme.atlassian.net', project: 'PROJ', ...config },
				labelPrefix,
				{
					env,
					fetch: jira.fetch,
					sleep: async (ms) => void waits.push(ms)
				}
			),
			getActiveTag: () => 'master',
			getLabelPrefix: () => labelPrefix
		});
		made.setTasksDomain(tmCore.tasks);
		return made;
	};
	const push = (domain = domainWith(), extra = {}) =>
		domain.push({ tag: 'master', delayMs: 0, ...extra });
	const pull = (domain = domainWith()) => domain.pull({ tag: 'master' });
	const tasks = async () =>
		(await new FileStorage(projectDir).loadTasks('master')) as Task[];
	const readTask = async (id: string) =>
		(await tasks()).find((t) => String(t.id) === id) as Task;
	const linkOf = async (id: string) =>
		(await readTask(id)).metadata?.github as GitHubLink;
	const setStatus = (id: string, status: Task['status']) =>
		tmCore.tasks.updateStatus(id, status, 'master');
	const inJira = () => jira.issues.map((i) => i.fields.status.name);
	const failure = (run: Promise<unknown>) =>
		run.then(
			() => expect.unreachable('should have failed'),
			(error) => error as Error & { hint?: string }
		);

	beforeEach(async () => {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-jira-'));
		const tgDir = path.join(projectDir, '.taskgraph');
		fs.mkdirSync(path.join(tgDir, 'tasks'), { recursive: true });
		fs.writeFileSync(path.join(tgDir, 'config.json'), '{}');
		await seedTasks(
			new FileStorage(projectDir),
			[
				makeTask('1', { status: 'in-progress', assignee: 'jane' }),
				makeTask('2', { dependencies: ['1'] }),
				makeTask('3', { status: 'done' })
			],
			'master'
		);
		tmCore = await createTmCore({ projectPath: projectDir });
		jira = new FakeJira();
		waits = [];
		env = { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN };
	});

	afterEach(async () => {
		await tmCore?.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('creates issues in their status, and has nothing to do the second time', async () => {
		expect(await push()).toMatchObject({ created: 3, warnings: [] });

		expect(inJira()).toEqual(['In Progress', 'To Do', 'Done']);
		expect(jira.issues[0]).toMatchObject({
			fields: { summary: '[1] Task 1', issuetype: { id: '3' } },
			properties: { taskgraph: { tag: 'master', id: '1' } }
		});
		expect(JSON.stringify(jira.issues)).not.toContain('<!--');
		expect(await linkOf('2')).toMatchObject({
			repo: 'PROJ',
			host: 'acme.atlassian.net',
			issueNumber: 'PROJ-2',
			issueId: '10002',
			url: 'https://acme.atlassian.net/browse/PROJ-2'
		});

		const { writes } = jira;
		expect(await push()).toMatchObject({ created: 0, updated: 0, skipped: 3 });
		expect(jira.writes).toBe(writes);
	});

	it('has nothing to do right after a push that searches do not show yet', async () => {
		jira.freezeIndex();
		await push();
		const { writes } = jira;

		expect(await push()).toMatchObject({ created: 0, updated: 0, skipped: 3 });
		expect(await pull()).toMatchObject({ applied: 0, conflicts: 0 });
		expect(jira.writes).toBe(writes);
	});

	it('does not take back a status from a search that shows the old one', async () => {
		await push();
		jira.freezeIndex();
		await setStatus('2', 'done');
		await push();

		expect(await pull()).toMatchObject({ applied: 0 });
		expect((await readTask('2')).status).toBe('done');
	});

	it('takes a status changed in Jira on pull, and sends one changed here on push', async () => {
		await push();
		jira.issues[0].fields.status = jira.status('Done');
		await setStatus('2', 'in-progress');

		expect(await pull()).toMatchObject({ applied: 1, conflicts: 0 });
		expect((await readTask('1')).status).toBe('done');
		await push();
		expect(inJira()).toEqual(['Done', 'In Progress', 'Done']);
		expect(await push()).toMatchObject({ updated: 0 });
	});

	it('keeps statuses that share a category apart, without any setting', async () => {
		await setStatus('1', 'review');
		await setStatus('2', 'blocked');
		await setStatus('3', 'cancelled');
		await push();

		expect(inJira()).toEqual(['In Progress', 'To Do', 'Done']);
		expect(await pull()).toMatchObject({ applied: 0, synced: 0 });
		expect((await tasks()).map((t) => t.status)).toEqual([
			'review',
			'blocked',
			'cancelled'
		]);
	});

	it('uses the Jira statuses config names, both ways', async () => {
		jira.statuses = {
			Backlog: 'new',
			'In Review': 'indeterminate',
			'In Progress': 'indeterminate',
			"Won't Do": 'done',
			Done: 'done'
		};
		const domain = domainWith({
			statuses: { review: 'in review', cancelled: "Won't Do" }
		});
		await setStatus('2', 'cancelled');
		await push(domain);
		expect(inJira()).toEqual(['In Progress', "Won't Do", 'Done']);

		jira.issues[0].fields.status = jira.status('In Review');
		expect(await pull(domain)).toMatchObject({ applied: 1 });
		expect((await readTask('1')).status).toBe('review');

		jira.issues[0].fields.status = jira.status('In Progress');
		await pull(domain);
		expect((await readTask('1')).status).toBe('in-progress');
	});

	it('pushes the rest when a workflow refuses one status, and names it', async () => {
		jira.workflow = {
			'To Do': ['In Progress'],
			'In Progress': ['To Do', 'Done']
		};
		await setStatus('1', 'done');
		await setStatus('2', 'in-progress');

		const error = await failure(push());

		expect(error.message).toContain(
			'PROJ-1 can\'t move from "To Do" to a status for done: its workflow only offers "In Progress"'
		);
		expect(error.hint).toContain('jira.statuses.done');
		expect(inJira()).toEqual(['To Do', 'In Progress', 'To Do']);

		jira.workflow = undefined;
		expect(await push()).toMatchObject({ created: 0, updated: 2 });
		expect(inJira()).toEqual(['Done', 'In Progress', 'Done']);
	});

	it('fills in a required resolution, and names another required field', async () => {
		jira.screens = {
			Done: {
				resolution: {
					name: 'Resolution',
					required: true,
					allowedValues: [
						{ id: '1', name: "Won't Do" },
						{ id: '2', name: 'Done' }
					]
				}
			}
		};
		await push();
		expect(inJira()[2]).toBe('Done');
		expect(
			jira.calls.find((c) => c.body?.transition?.id === 'to Done')?.body.fields
		).toEqual({ resolution: { id: '2' } });

		jira.screens.Done.customfield_1 = { name: 'Root cause', required: true };
		await setStatus('2', 'done');
		const error = await failure(push());
		expect(error.message).toContain(
			'PROJ-2 can\'t move to "Done": Jira asks for "Root cause"'
		);
		expect(error.hint).toContain('Move it in Jira');
	});

	it('goes on past a status change Jira itself turns down', async () => {
		await push();
		await setStatus('1', 'done');
		await setStatus('2', 'done');
		jira.rules = { 'PROJ-1': 'Root cause is required' };

		const error = await failure(push());

		expect(error.message).toContain('Root cause is required');
		expect(error.hint).toContain('Move it in Jira');
		expect(inJira()).toEqual(['In Progress', 'Done', 'Done']);
	});

	it('moves an issue that lost its taskgraph label', async () => {
		await push();
		jira.issues[1].fields.labels = ['mine'];
		await setStatus('2', 'in-progress');

		await push();

		expect(inJira()[1]).toBe('In Progress');
		expect(jira.issues[1].fields.labels).toContain('mine');
		expect(await pull()).toMatchObject({ applied: 0 });
	});

	it('keeps labels and status of an issue moved to another project', async () => {
		await push();
		const [, issue] = jira.issues;
		issue.fields.labels.push('customer-x');
		issue.fields.status = jira.status('Done');
		issue.key = 'MOB-7';
		jira.moved = { 'MOB-7': 'PROJ-2' };
		await tmCore.tasks.modifyTask('2', () => ({ title: 'New' }), 'master');

		await push();

		expect(issue.fields.summary).toBe('[2] New');
		expect(issue.fields.labels).toContain('customer-x');
		expect(issue.fields.status.name).toBe('Done');
	});

	it('reads the labels of the prefix used before', async () => {
		await setStatus('1', 'review');
		await setStatus('2', 'deferred');
		await push();
		const renamed = domainWith({}, 'tg');

		expect(await pull(renamed)).toMatchObject({ applied: 0 });
		await push(renamed);
		expect(jira.issues[1].fields.labels).toEqual(
			expect.arrayContaining(['tg', 'tg:status/deferred'])
		);
		expect(jira.issues[1].fields.labels.join()).not.toContain('taskgraph');
	});

	it('reads a status config does not name as the normal one of its category', async () => {
		jira.statuses = {
			Selected: 'new',
			Backlog: 'new',
			Done: 'done',
			Closed: 'done'
		};
		await setStatus('1', 'pending');
		const domain = domainWith({
			statuses: { pending: 'Selected', done: 'Done' }
		});
		await push(domain);
		jira.issues[0].fields.status = jira.status('Closed');
		jira.issues[1].fields.status = jira.status('Backlog');

		await pull(domain);

		expect((await tasks()).map((t) => t.status)).toEqual([
			'done',
			'pending',
			'done'
		]);
	});

	it('moves to the named status from an unnamed one, but not one already read so', async () => {
		jira.statuses = {
			Backlog: 'new',
			Selected: 'new',
			'In Review': 'indeterminate',
			'In Development': 'indeterminate',
			"Won't Do": 'done',
			Shipped: 'done'
		};
		const domain = domainWith({
			statuses: {
				pending: 'Selected',
				'in-progress': 'In Development',
				done: 'Shipped'
			}
		});
		await setStatus('1', 'review');
		await setStatus('3', 'cancelled');
		await push(domain);
		expect(inJira()).toEqual(['In Review', 'Selected', "Won't Do"]);

		await setStatus('1', 'in-progress');
		await setStatus('3', 'done');
		await push(domain);
		expect(inJira()).toEqual(['In Development', 'Selected', 'Shipped']);

		jira.issues[1].fields.status = jira.status('Backlog');
		await tmCore.tasks.modifyTask('2', () => ({ title: 'New' }), 'master');
		await push(domain);
		expect(jira.issues[1].fields.summary).toBe('[2] New');
		expect(inJira()[1]).toBe('Backlog');
	});

	it('keeps a status changed in Jira when the label prefix changes', async () => {
		await push();
		jira.issues[1].fields.status = jira.status('Done');
		const renamed = domainWith({}, 'tg');

		await push(renamed);
		expect(inJira()[1]).toBe('Done');
		expect(await pull(renamed)).toMatchObject({ applied: 1 });
		expect((await readTask('2')).status).toBe('done');
	});

	it('keeps the link when a new issue cannot be read back', async () => {
		jira.freezeIndex();
		jira.failRead = 'PROJ-1';
		await push();
		await push();

		expect(jira.issues).toHaveLength(3);
		expect(inJira()).toEqual(['In Progress', 'To Do', 'Done']);
	});

	it('shortens a title Jira would refuse', async () => {
		await tmCore.tasks.modifyTask(
			'2',
			() => ({ title: 'x'.repeat(300) }),
			'master'
		);
		await push();
		expect(jira.issues[1].fields.summary).toHaveLength(255);
	});

	it('names a field the project requires on new issues', async () => {
		jira.required = { customfield_7: 'Team is required.' };

		const error = await failure(push());

		expect(error.message).toContain('Team is required.');
		expect(error.hint).toContain('make it optional');
	});

	it.each([
		[{ JIRA_EMAIL: EMAIL }, 'JIRA_API_TOKEN not set'],
		[{}, 'JIRA_EMAIL and JIRA_API_TOKEN not set'],
		[
			{ JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: 'expired-token' },
			'did not accept JIRA_EMAIL and JIRA_API_TOKEN'
		]
	])(
		'says how to sign in, and never shows the token (%#)',
		async (vars, message) => {
			env = vars;
			const domain = domainWith();

			const error = await failure(push(domain));

			expect(error.message).toContain(message);
			expect(error.hint).toContain('JIRA_API_TOKEN');
			expect(`${error.message}${error.hint}`).not.toContain('expired-token');
			expect(await domain.status()).toMatchObject({
				tracker: 'Jira',
				ghAvailable: false
			});
		}
	);

	it("says which setting to check for a project it can't see", async () => {
		const error = await failure(push(domainWith({ project: 'NOPE' })));

		expect(error.message).toContain('No project could be found');
		expect(error.hint).toContain('jira.project');
		expect(await domainWith({ project: 'NOPE' }).status()).toMatchObject({
			ghAvailable: true,
			repoProblem: { fix: expect.stringContaining('jira.project') }
		});
		expect(await domainWith().status()).not.toHaveProperty('repoProblem');
	});

	it('pushes the rest past an issue deleted in Jira, and says how to replace it', async () => {
		await push();
		jira.issues.shift();
		await tmCore.tasks.modifyTask(
			'1',
			() => ({ title: 'One, again' }),
			'master'
		);
		await tmCore.tasks.modifyTask(
			'2',
			() => ({ title: 'Two, again' }),
			'master'
		);

		const error = await failure(push());

		expect(error.message).toContain('Task 1: PROJ-1 was deleted in Jira');
		expect(error.hint).toContain('taskgraph issues unlink 1 --tag master');
		expect(jira.issues[0].fields.summary).toContain('Two, again');
	});

	it('waits out a rate limit', async () => {
		jira.queued = [
			new Response(null, { status: 429, headers: { 'retry-after': '7' } }),
			new Response(null, { status: 429 })
		];

		expect(await push()).toMatchObject({ created: 3 });
		expect(waits).toEqual([7000, 10_000]);
	});

	it('imports open issues with their text, and leaves them alone on push', async () => {
		jira.add('Fix login', {
			description: {
				type: 'doc',
				content: [
					{ type: 'paragraph', content: [{ type: 'text', text: 'It 500s' }] }
				]
			}
		});
		jira.add('Old', { status: jira.status('Done') });

		const result = await domainWith().import({ tag: 'master' });

		expect(result).toMatchObject({ created: 1, repo: 'PROJ' });
		const task = await readTask('4');
		expect(task.title).toBe('Fix login (PROJ-1)');
		expect(task.details).toContain('https://acme.atlassian.net/browse/PROJ-1');
		expect(task.details).toContain('It 500s');

		await push();
		expect(jira.issues[0].fields).toMatchObject({
			summary: 'Fix login',
			labels: []
		});
		jira.issues[0].fields.status = jira.status('Done');
		await pull();
		expect((await readTask('4')).status).toBe('done');
	});

	it('finds a lost link again by the issue property, but only on its own issues', async () => {
		await push();
		await domainWith().unlink('1');
		await domainWith().unlink('2');
		jira.issues[1].fields.creator = { accountId: 'someone' };

		expect(await push()).toMatchObject({ created: 1, updated: 1 });
		expect((await linkOf('1')).issueNumber).toBe('PROJ-1');
		expect((await linkOf('2')).issueNumber).toBe('PROJ-4');
	});

	it('closes orphans when asked', async () => {
		await push();
		await new FileStorage(projectDir).deleteTask('2', 'master');

		expect(await push(domainWith(), { closeOrphans: true })).toMatchObject({
			closed: 1
		});
		expect(inJira()[1]).toBe('Done');
	});
});
