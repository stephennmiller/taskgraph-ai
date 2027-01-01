/**
 * @fileoverview GlabCliClient against a fake `glab` on PATH: the REST
 * routes, bodies and flags it sends, and how it maps GitLab's answers
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GlabCliClient } from '../../../src/modules/github/adapters/glab-cli-client.js';

interface Call {
	args: string[];
	body: any;
}

const ISSUE = {
	iid: 7,
	web_url: 'https://gitlab.com/acme/app/-/issues/7',
	title: 'Task',
	description: null,
	labels: ['taskgraph'],
	assignees: [{ username: 'Jane.Doe' }],
	state: 'opened',
	author: { username: 'jane.doe' }
};

describe('GlabCliClient', () => {
	let dir: string;
	let logFile: string;
	const originalPath = process.env.PATH;

	/** Each answer is keyed by "METHOD path"; a missing route answers 404 */
	function fakeGlab(routes: Record<string, unknown>): void {
		const routesFile = path.join(dir, 'routes.json');
		fs.writeFileSync(routesFile, JSON.stringify(routes));
		fs.writeFileSync(
			path.join(dir, 'bin', 'glab'),
			`#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const stdin = args.includes('--input') ? fs.readFileSync(0, 'utf8') : '';
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, body: stdin ? JSON.parse(stdin) : null }) + '\\n');
const method = args[args.indexOf('-X') + 1];
const route = method + ' ' + args[args.indexOf('-X') + 2];
const routes = JSON.parse(fs.readFileSync(${JSON.stringify(routesFile)}, 'utf8'));
const found = route in routes;
process.stdout.write('HTTP/2.0 ' + (found ? 200 : 404) + ' x\\r\\ncontent-type: application/json\\r\\n\\r\\n' + JSON.stringify(found ? routes[route] : { message: '404 Not found' }));
process.exit(found ? 0 : 1);
`,
			{ mode: 0o755 }
		);
	}

	function calls(): Call[] {
		return fs
			.readFileSync(logFile, 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line));
	}

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-glab-'));
		fs.mkdirSync(path.join(dir, 'bin'));
		logFile = path.join(dir, 'calls.log');
		process.env.PATH = `${path.join(dir, 'bin')}${path.delimiter}${originalPath}`;
	});

	afterEach(() => {
		process.env.PATH = originalPath;
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const client = () =>
		new GlabCliClient('acme/sub/app', { hostname: 'gitlab.example.com' });
	const project = 'projects/acme%2Fsub%2Fapp';

	it('refuses a path that is not group/project', () => {
		expect(() => new GlabCliClient('app', { hostname: 'gitlab.com' })).toThrow(
			/expected group\/project/
		);
		expect(
			() => new GlabCliClient('a/..', { hostname: 'gitlab.com' })
		).toThrow();
	});

	it('lists issues by iid, mapping opened to open, on the given host', async () => {
		fakeGlab({
			[`GET ${project}/issues?labels=taskgraph&state=opened&per_page=100&page=1`]:
				[ISSUE]
		});
		const issues = await client().listIssues('taskgraph', 'open');
		expect(issues).toEqual([
			{
				number: 7,
				url: ISSUE.web_url,
				title: 'Task',
				body: '',
				labels: ['taskgraph'],
				assignees: ['jane.doe'],
				state: 'open',
				author: 'jane.doe'
			}
		]);
		expect(calls()[0].args.slice(0, 3)).toEqual([
			'api',
			'-i',
			// One argument, so a host can never read as a flag
			'--hostname=gitlab.example.com'
		]);
	});

	it('creates an issue with labels, assignee ids and milestone id', async () => {
		fakeGlab({
			'GET users?username=jane.doe': [{ id: 42 }],
			[`POST ${project}/issues`]: ISSUE
		});
		await client().createIssue({
			title: 'Task',
			body: 'Body',
			labels: ['taskgraph', 'taskgraph:pending'],
			assignees: ['jane.doe'],
			milestone: 3,
			type: 'task'
		});
		// Without it, older glab versions send no content type
		expect(calls().at(-1)?.args).toContain(
			'--header=Content-Type: application/json'
		);
		expect(calls().at(-1)?.body).toEqual({
			title: 'Task',
			description: 'Body',
			labels: 'taskgraph,taskgraph:pending',
			assignee_ids: [42],
			milestone_id: 3,
			issue_type: 'task'
		});
	});

	it('closes with state_event and drops the close reason', async () => {
		fakeGlab({ [`PUT ${project}/issues/7`]: { ...ISSUE, state: 'closed' } });
		const issue = await client().updateIssue(7, {
			state: 'closed',
			stateReason: 'not_planned'
		});
		expect(calls()[0].body).toEqual({ state_event: 'close' });
		expect(issue.state).toBe('closed');
	});

	it('removing the last assignee clears them', async () => {
		fakeGlab({
			[`GET ${project}/issues/7`]: ISSUE,
			[`PUT ${project}/issues/7`]: { ...ISSUE, assignees: [] }
		});
		await client().changeAssignees(7, 'remove', ['Jane.Doe']);
		expect(calls().at(-1)?.body).toEqual({ assignee_ids: [0] });
	});

	it('puts a new assignee first, the one GitLab Free keeps', async () => {
		fakeGlab({
			[`GET ${project}/issues/7`]: ISSUE,
			'GET users?username=sam': [{ id: 5 }],
			'GET users?username=jane.doe': [{ id: 42 }],
			[`PUT ${project}/issues/7`]: ISSUE
		});
		await client().changeAssignees(7, 'add', ['sam']);
		expect(calls().at(-1)?.body).toEqual({ assignee_ids: [5, 42] });
	});

	it('keeps only open merge requests that close an issue', async () => {
		fakeGlab({
			[`GET ${project}/issues/7/closed_by`]: [
				{ iid: 3, state: 'opened' },
				{ iid: 4, state: 'merged' }
			],
			[`GET ${project}/issues/8/closed_by`]: []
		});
		expect(await client().getClosingPullRequests([7, 8])).toEqual(
			new Map([[7, [3]]])
		);
	});

	it('creates missing labels with a # colour', async () => {
		fakeGlab({
			[`GET ${project}/labels?per_page=100&page=1`]: [{ name: 'Taskgraph' }],
			[`POST ${project}/labels`]: {}
		});
		await client().ensureLabels([
			{ name: 'taskgraph', color: 'ededed', description: 'a' },
			{ name: 'taskgraph:done', color: '0e8a16', description: 'b' }
		]);
		expect(calls().at(-1)?.body).toEqual({
			name: 'taskgraph:done',
			color: '#0e8a16',
			description: 'b'
		});
		expect(calls()).toHaveLength(2);
	});

	it('refuses anything but an issue number before it calls glab', async () => {
		fakeGlab({});
		for (const issue of ['comments/9', '../../other/issues/5', 'PROJ-1', 0]) {
			await expect(client().updateIssue(issue, { title: 'x' })).rejects.toThrow(
				/is not an issue number/
			);
		}
		expect(fs.existsSync(logFile)).toBe(false);
	});

	it('says GitLab and the status on a failed call', async () => {
		fakeGlab({});
		await expect(client().listMilestones()).rejects.toThrow(
			`GitLab request GET ${project}/milestones?state=all&per_page=100&page=1 failed (404): 404 Not found`
		);
	});

	it('names an issue that is gone', async () => {
		fakeGlab({});
		await expect(client().getIssue(9)).rejects.toThrow(
			"Issue #9 was deleted in GitLab, or your account can't see it (404)"
		);
	});
});
