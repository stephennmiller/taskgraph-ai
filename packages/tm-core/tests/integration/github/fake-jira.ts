/**
 * @fileoverview A Jira Cloud site behind `fetch`: one project with a
 * workflow, whose search can lag behind writes. It checks requests as Jira
 * does: the sign-in, ADF descriptions and required fields.
 */

import type { AdfNode } from '../../../src/modules/github/adapters/jira-adf.js';
import type { JiraTransition } from '../../../src/modules/github/adapters/jira-status.js';

export const EMAIL = 'jane@acme.test';
export const TOKEN = 'token-of-jane';

/** Status name -> category key */
export type Statuses = Record<string, 'new' | 'indeterminate' | 'done'>;

export interface FakeIssue {
	id: string;
	key: string;
	fields: {
		summary: string;
		description: AdfNode | null;
		labels: string[];
		status: { name: string; statusCategory: { key: string } };
		creator: { accountId: string };
		issuetype?: { id: string };
	};
	properties: Record<string, unknown>;
}

const json = (status: number, data?: unknown, headers = {}) =>
	new Response(data === undefined ? null : JSON.stringify(data), {
		status,
		headers
	});

const fail = (status: number, message: string, errors = {}) =>
	json(status, { errorMessages: message ? [message] : [], errors });

export class FakeJira {
	project = 'PROJ';
	statuses: Statuses = {
		'To Do': 'new',
		'In Progress': 'indeterminate',
		Done: 'done'
	};
	/** Where an issue can go from a status; anywhere when left out */
	workflow?: Record<string, string[]>;
	/** Fields a transition to a status requires */
	screens: Record<string, NonNullable<JiraTransition['fields']>> = {};
	/** Fields the project requires on create, by ID, with Jira's message */
	required: Record<string, string> = {};
	/** Old keys of issues that moved to another project, by their new one */
	moved: Record<string, string> = {};
	/** Issues a workflow rule holds back, with what it says */
	rules: Record<string, string> = {};
	/** The next read of this issue fails */
	failRead?: string;
	issues: FakeIssue[] = [];
	/** Set: searches answer from this copy instead */
	index?: FakeIssue[];
	pageSize = 2;
	/** Answers to give before any other, such as a rate limit */
	queued: Response[] = [];
	calls: Array<{ method: string; url: string; body?: any }> = [];

	get writes(): number {
		return this.calls.filter(
			(c) => c.method !== 'GET' && !/search|bulkfetch/.test(c.url)
		).length;
	}

	/** Searches stop seeing writes made from now on */
	freezeIndex(): void {
		this.index = structuredClone(this.issues);
	}

	status(name: string) {
		return { name, statusCategory: { key: this.statuses[name] } };
	}

	/** An issue someone made in Jira */
	add(summary: string, fields: Partial<FakeIssue['fields']> = {}): FakeIssue {
		const n = this.issues.length + 1;
		const issue: FakeIssue = {
			id: String(10000 + n),
			key: `${this.project}-${n}`,
			fields: {
				summary,
				description: null,
				labels: [],
				status: this.status(Object.keys(this.statuses)[0]),
				creator: { accountId: 'someone' },
				...fields
			},
			properties: {}
		};
		this.issues.push(issue);
		return issue;
	}

	readonly fetch: typeof fetch = async (input, init = {}) => {
		const url = new URL(String(input));
		const method = init.method ?? 'GET';
		const body = init.body ? JSON.parse(String(init.body)) : undefined;
		this.calls.push({ method, url: String(input), body });
		const queued = this.queued.shift();
		if (queued) return queued;
		const auth = new Headers(init.headers).get('authorization');
		const wanted = Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64');
		if (auth !== `Basic ${wanted}`) return fail(401, 'Unauthorized');
		return this.answer(method, url.pathname.replace('/rest/api/3/', ''), body);
	};

	private answer(method: string, path: string, body: any): Response {
		if (path === 'myself') return json(200, { accountId: 'jane-id' });
		if (path.startsWith('project/')) {
			if (path !== `project/${this.project}`) {
				return fail(404, `No project could be found with key '${path}'.`);
			}
			return json(200, {
				key: this.project,
				name: 'Project',
				issueTypes: [
					{ id: '1', name: 'Epic', subtask: false, hierarchyLevel: 1 },
					{ id: '2', name: 'Story', subtask: false, hierarchyLevel: 0 },
					{ id: '3', name: 'Task', subtask: false, hierarchyLevel: 0 },
					{ id: '4', name: 'Sub-task', subtask: true, hierarchyLevel: -1 }
				]
			});
		}
		if (path === 'search/jql') return this.search(body);
		if (path === 'issue/bulkfetch') {
			const ids = new Set(body.issueIdsOrKeys);
			return json(200, { issues: this.issues.filter((i) => ids.has(i.id)) });
		}
		if (method === 'POST' && path === 'issue') return this.create(body);
		const [, ref, sub] = path.split('/');
		const issue = this.issues.find(
			(i) => i.key === ref || i.id === ref || this.moved[i.key] === ref
		);
		if (!issue) return fail(404, 'Issue does not exist');
		if (sub === 'transitions') return this.transition(method, issue, body);
		if (method === 'PUT') {
			this.write(issue, body);
			return json(204);
		}
		if (issue.key === this.failRead) {
			this.failRead = undefined;
			return fail(500, 'Internal error');
		}
		return json(200, issue);
	}

	private search(body: any): Response {
		const label = /labels = "([^"]+)"/.exec(body.jql)?.[1];
		const open = body.jql.includes('statusCategory != Done');
		const found = (this.index ?? this.issues).filter(
			({ key, fields }) =>
				key.startsWith(`${this.project}-`) &&
				(!label || fields.labels.includes(label)) &&
				(!open || fields.status.statusCategory.key !== 'done')
		);
		const at = Number(body.nextPageToken ?? 0);
		const next = at + this.pageSize;
		return json(200, {
			issues: found.slice(at, next),
			...(next < found.length && { nextPageToken: String(next) })
		});
	}

	private create(body: any): Response {
		const missing = Object.entries(this.required).filter(
			([id]) => body.fields[id] === undefined
		);
		if (missing.length > 0) {
			return fail(400, '', Object.fromEntries(missing));
		}
		if (body.fields.description.type !== 'doc') {
			return fail(400, '', { description: 'not an ADF document' });
		}
		const { project: _, ...fields } = body.fields;
		const issue = this.add('', { creator: { accountId: 'jane-id' } });
		this.write(issue, { fields, properties: body.properties });
		return json(201, { id: issue.id, key: issue.key });
	}

	private write(issue: FakeIssue, body: any): void {
		Object.assign(issue.fields, body.fields);
		for (const { key, value } of body.properties ?? []) {
			issue.properties[key] = value;
		}
	}

	private transition(method: string, issue: FakeIssue, body: any): Response {
		const from = issue.fields.status.name;
		const names =
			this.workflow?.[from] ??
			Object.keys(this.statuses).filter((s) => s !== from);
		if (method === 'GET') {
			return json(200, {
				transitions: names.map((name) => ({
					id: `to ${name}`,
					name: `Move to ${name}`,
					to: this.status(name),
					fields: this.screens[name] ?? {}
				}))
			});
		}
		if (this.rules[issue.key]) return fail(400, this.rules[issue.key]);
		const to = String(body.transition.id).replace('to ', '');
		const missing = Object.keys(this.screens[to] ?? {}).filter(
			(id) => body.fields?.[id] === undefined
		);
		if (!names.includes(to) || missing.length > 0) {
			return fail(400, 'It is not on the appropriate screen');
		}
		issue.fields.status = this.status(to);
		return json(204);
	}
}
