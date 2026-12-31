/**
 * @fileoverview IssueClient for Jira Cloud's REST API v3.
 *
 * Jira differs from GitHub in four ways this hides: status changes go
 * through the project's workflow (jira-status.ts), bodies are ADF
 * (jira-adf.ts), the marker line is kept as an issue property, and a search
 * can miss what was written moments ago. Milestones, boards, assignees and
 * issue links throw NOT_IMPLEMENTED.
 */

import {
	ERROR_CODES,
	errorWithHint,
	TaskGraphError
} from '../../../common/errors/taskgraph-error.js';
import type { TaskStatus } from '../../../common/types/index.js';
import {
	markerFor,
	ownedPrefixes,
	parseMarker
} from '../services/issue-renderer.js';
import { statusFromIssue } from '../services/issue-status.js';
import type { IssueRef, RemoteIssue, RepoInfo } from '../types.js';
import { defaultSleep } from './cli-api.js';
import type {
	CreateIssueInput,
	IssueClient,
	UpdateIssueInput
} from './issue-tracker.interface.js';
import { type AdfNode, adfToMarkdown, markdownToAdf } from './jira-adf.js';
import {
	assertProjectKey,
	JIRA_SIGN_IN_HINT,
	type JiraConfig,
	jiraAuthorization
} from './jira-config.js';
import {
	type JiraStatus,
	type JiraTransition,
	pickTransition,
	taskStatusOf,
	transitionFields
} from './jira-status.js';

/** The issue property that holds the marker's tag and task ID */
const PROPERTY = 'taskgraph';
const FIELDS = ['summary', 'description', 'labels', 'status', 'creator'];
const PAGE_SIZE = 100;
const MAX_RETRIES = 3;
const MAX_WAIT_MS = 120_000;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/;

export interface JiraClientOptions
	extends Pick<JiraConfig, 'host' | 'statuses'> {
	/** `github.labelPrefix`; labels with it are push's */
	labelPrefix: string;
	env?: NodeJS.ProcessEnv;
	/** Injectable for tests */
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	/** How long one request may take; defaults to 60 seconds */
	timeoutMs?: number;
}

interface RawIssue {
	id: string;
	key: string;
	fields: {
		summary: string;
		description?: AdfNode | null;
		labels?: string[];
		status: JiraStatus;
		creator?: { accountId?: string } | null;
	};
	properties?: Record<string, unknown>;
}

interface RawProject {
	key: string;
	name: string;
	issueTypes?: Array<{
		id: string;
		name: string;
		subtask?: boolean;
		hierarchyLevel?: number;
	}>;
}

const lacks = (feature: string) => async (): Promise<never> => {
	throw new TaskGraphError(
		`Jira ${feature} aren't supported yet`,
		ERROR_CODES.NOT_IMPLEMENTED
	);
};

const quoted = (value: string) =>
	`"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** A title as Jira takes one: a single line of up to 255 characters */
const summaryOf = (title: string) =>
	title.replace(/\s+/g, ' ').trim().slice(0, 255);

/** `issue/<key>` for a request path */
function issuePath(issue: IssueRef): string {
	if (!ISSUE_KEY.test(String(issue))) {
		throw new TaskGraphError(
			`${JSON.stringify(issue)} is not a Jira issue key`,
			ERROR_CODES.INVALID_INPUT
		);
	}
	return `issue/${issue}`;
}

/** Jira answers `{ errorMessages: [], errors: { field: message } }` */
function errorText(data: any): string {
	return [
		...(Array.isArray(data?.errorMessages) ? data.errorMessages : []),
		...Object.entries(data?.errors ?? {}).map(([field, m]) => `${field}: ${m}`)
	].join('; ');
}

export class JiraClient implements IssueClient {
	private project?: Promise<RawProject>;
	private account?: Promise<string>;

	constructor(
		private readonly key: string,
		private readonly options: JiraClientOptions
	) {
		assertProjectKey(key);
	}

	/** Under the project's current key: Jira still finds it by an old one */
	async getRepo(): Promise<RepoInfo> {
		const { key } = await this.readProject();
		return {
			fullName: key,
			url: `https://${this.options.host}/browse/${key}`
		};
	}

	getViewer(): Promise<string> {
		this.account ??= this.request('GET', 'myself').then((me) => me.accountId);
		return this.account;
	}

	async listIssues(
		label?: string,
		state: 'open' | 'all' = 'all',
		written: string[] = []
	): Promise<RemoteIssue[]> {
		// A search as nobody, or in a project you can't see, says only that
		// the project doesn't exist: these two say what is wrong
		await this.getViewer();
		const project = await this.readProject();
		const jql = [
			`project = ${quoted(this.key)}`,
			...(label ? [`labels = ${quoted(label)}`] : []),
			...(state === 'open' ? ['statusCategory != Done'] : [])
		].join(' AND ');
		const byId = new Map<string, RawIssue>();
		let nextPageToken: string | undefined;
		do {
			const page = await this.request('POST', 'search/jql', {
				jql: `${jql} ORDER BY created ASC`,
				fields: FIELDS,
				properties: [PROPERTY],
				maxResults: PAGE_SIZE,
				...(nextPageToken && { nextPageToken })
			});
			for (const issue of page.issues as RawIssue[]) byId.set(issue.id, issue);
			nextPageToken = page.nextPageToken || undefined;
		} while (nextPageToken);

		// The search index lags behind writes; these come from the issue itself
		for (let at = 0; at < written.length; at += PAGE_SIZE) {
			const fresh = await this.request('POST', 'issue/bulkfetch', {
				issueIdsOrKeys: written.slice(at, at + PAGE_SIZE),
				fields: FIELDS,
				properties: [PROPERTY]
			});
			for (const issue of fresh.issues as RawIssue[]) {
				const inProject = issue.key.startsWith(`${project.key}-`);
				const labelled = !label || issue.fields.labels?.includes(label);
				if (inProject && labelled) byId.set(issue.id, issue);
				else byId.delete(issue.id);
			}
		}
		return [...byId.values()]
			.map((issue) => this.toRemote(issue))
			.filter((issue) => state === 'all' || issue.state === 'open');
	}

	async getIssue(issue: IssueRef): Promise<RemoteIssue> {
		return this.toRemote(await this.readIssue(issuePath(issue)));
	}

	/**
	 * The new issue has its project's first status, whatever the labels say:
	 * an update moves it, so a workflow that refuses can't lose the issue
	 */
	async createIssue(input: CreateIssueInput): Promise<RemoteIssue> {
		const type = await this.issueType(input.type);
		const fields = {
			summary: summaryOf(input.title),
			labels: this.withStatus(input.labels, 'pending'),
			description: this.description(input.body)
		};
		const properties = this.properties(input.body);
		const { id, key } = await this.request(
			'POST',
			'issue',
			{
				fields: {
					project: { key: this.key },
					issuetype: { id: type },
					...fields
				},
				properties
			},
			'If a field is required, make it optional for this issue type in the Jira project, or give it a default value'
		);
		// Without its key the next push would create it again: a failed read
		// must not lose that, and pass on what was sent
		const raw = await this.readIssue(`issue/${id}`).catch(
			async (): Promise<RawIssue> => ({
				id,
				key,
				fields: {
					...fields,
					status: { name: '' },
					creator: { accountId: await this.getViewer() }
				},
				properties: Object.fromEntries(properties.map((p) => [p.key, p.value]))
			})
		);
		// It reads as pending wherever the project starts it, so no update
		// would move it to the status config names for pending
		if (
			input.labels.some((l) => this.labelledStatus(l) === 'pending') &&
			this.options.statuses.has('pending') &&
			!this.isNamed(raw.fields.status, 'pending')
		) {
			raw.fields.status = await this.transition(
				issuePath(key),
				key,
				raw.fields.status,
				'pending'
			).catch(() => raw.fields.status);
		}
		return this.toRemote(raw);
	}

	/** @throws TASK_STATUS_ERROR, with nothing written, when the workflow refuses the status */
	async updateIssue(
		issue: IssueRef,
		input: UpdateIssueInput
	): Promise<RemoteIssue> {
		const path = issuePath(issue);
		const raw = await this.readIssue(path);
		const { fields } = raw;
		const labels = input.labels ?? fields.labels ?? [];
		let status = this.statusOf(raw);
		if (input.state) {
			status = statusFromIssue(
				{ ...this.toRemote(raw), ...input, labels, state: input.state },
				undefined,
				this.options.labelPrefix
			);
			fields.status = await this.moveTo(path, raw, status);
		}
		fields.labels = this.withStatus(labels, status);
		if (input.title !== undefined) fields.summary = summaryOf(input.title);
		if (input.body !== undefined) {
			fields.description = this.description(input.body);
			raw.properties = Object.fromEntries(
				this.properties(input.body).map((p) => [p.key, p.value])
			);
		}
		await this.request('PUT', path, {
			fields: {
				labels: fields.labels,
				...(input.title !== undefined && { summary: fields.summary }),
				...(input.body !== undefined && { description: fields.description })
			},
			...(input.body !== undefined && {
				properties: this.properties(input.body)
			})
		});
		return this.toRemote(raw);
	}

	async listIssueTypes(): Promise<string[]> {
		return (await this.issueTypes()).map((t) => t.name);
	}

	/** Jira makes a label when an issue first carries it */
	async ensureLabels(): Promise<void> {}

	changeAssignees = lacks('assignees');
	listMilestones = lacks('milestones');
	getBlockedBy = lacks('issue links');
	changeBlockedBy = lacks('issue links');
	getClosingPullRequests = lacks('pull requests');
	getProject = lacks('boards');
	getProjectItems = lacks('boards');
	addToProject = lacks('boards');
	setProjectField = lacks('boards');

	/**
	 * Move the issue to the status that stands for `wanted`. One that already
	 * reads as `wanted` stays where someone put it
	 */
	private async moveTo(
		path: string,
		raw: RawIssue,
		wanted: TaskStatus
	): Promise<JiraStatus> {
		const { key, fields } = raw;
		const { statuses } = this.options;
		const there = statuses.has(wanted)
			? this.isNamed(fields.status, wanted)
			: taskStatusOf(fields.status, wanted, statuses) === wanted;
		if (there || this.statusOf(raw) === wanted) return fields.status;
		return this.transition(path, key, fields.status, wanted);
	}

	/** Whether config names this Jira status for the task status */
	private isNamed(status: JiraStatus, wanted: TaskStatus): boolean {
		return (
			this.options.statuses.get(wanted)?.toLowerCase() ===
			status.name.toLowerCase()
		);
	}

	private async transition(
		path: string,
		key: string,
		from: JiraStatus,
		wanted: TaskStatus
	): Promise<JiraStatus> {
		const { transitions } = await this.request(
			'GET',
			`${path}/transitions?expand=transitions.fields`
		);
		const transition = pickTransition(
			key,
			from,
			wanted,
			transitions as JiraTransition[],
			this.options.statuses
		);
		const required = transitionFields(key, transition, wanted);
		await this.request('POST', `${path}/transitions`, {
			transition: { id: transition.id },
			...(required && { fields: required })
		}).catch((error) => {
			if (!/\((400|409)\)/.test(error.message)) throw error;
			// The workflow has a rule its transition didn't tell
			throw errorWithHint(
				ERROR_CODES.TASK_STATUS_ERROR,
				`${key} can't move to "${transition.to.name}": ${error.message}`,
				'Move it in Jira, where it says what is missing, then push again'
			);
		});
		return transition.to;
	}

	/**
	 * The status in one of push's status labels, undefined for another label.
	 * One with the default prefix counts too, until push has relabelled it
	 */
	private labelledStatus(label: string): string | undefined {
		const start = ownedPrefixes(this.options.labelPrefix)
			.map((prefix) => `${prefix}:status/`.toLowerCase())
			.find((s) => label.toLowerCase().startsWith(s));
		return start && label.slice(start.length);
	}

	private statusOf({ fields }: RawIssue): TaskStatus {
		const labelled = fields.labels
			?.map((l) => this.labelledStatus(l))
			.find(Boolean);
		return taskStatusOf(
			fields.status,
			labelled as TaskStatus | undefined,
			this.options.statuses
		);
	}

	/** The labels with `status` as the one status label, closed or not */
	private withStatus(labels: string[], status: TaskStatus): string[] {
		return [
			...labels.filter((l) => !this.labelledStatus(l)),
			`${this.options.labelPrefix}:status/${status}`
		];
	}

	private toRemote(raw: RawIssue): RemoteIssue {
		const status = this.statusOf(raw);
		const closed = status === 'done' || status === 'cancelled';
		const body = adfToMarkdown(raw.fields.description);
		const marker = raw.properties?.[PROPERTY] as
			| { tag?: unknown; id?: unknown }
			| undefined;
		return {
			number: raw.key,
			id: raw.id,
			url: `https://${this.options.host}/browse/${raw.key}`,
			title: raw.fields.summary,
			body:
				typeof marker?.tag === 'string' && typeof marker.id === 'string'
					? `${markerFor(marker.tag, marker.id)}\n\n${body}`
					: body,
			labels: this.withStatus(raw.fields.labels ?? [], status),
			assignees: [],
			state: closed ? 'closed' : 'open',
			...(closed && {
				stateReason: status === 'done' ? 'completed' : 'not_planned'
			}),
			author: raw.fields.creator?.accountId
		};
	}

	private description(body: string): AdfNode {
		return markdownToAdf(
			parseMarker(body) ? body.slice(body.indexOf('-->') + 3) : body
		);
	}

	private properties(body: string) {
		const marker = parseMarker(body);
		return marker ? [{ key: PROPERTY, value: marker }] : [];
	}

	private readIssue(path: string): Promise<RawIssue> {
		return this.request(
			'GET',
			`${path}?fields=${FIELDS.join(',')}&properties=${PROPERTY}`
		);
	}

	private readProject(): Promise<RawProject> {
		this.project ??= this.request(
			'GET',
			`project/${this.key}`,
			undefined,
			`Check jira.project in .taskgraph/config.json, and that JIRA_EMAIL's account can open the project`
		);
		return this.project;
	}

	private async issueTypes() {
		const { issueTypes = [] } = await this.readProject();
		return issueTypes.filter((t) => !t.subtask && !t.hierarchyLevel);
	}

	/** The named type's ID, or else Task's, or else the project's first */
	private async issueType(name = 'Task'): Promise<string> {
		const types = await this.issueTypes();
		const type =
			types.find((t) => t.name.toLowerCase() === name.toLowerCase()) ??
			types[0];
		if (type) return type.id;
		throw errorWithHint(
			ERROR_CODES.API_ERROR,
			`Jira project ${this.key} has no issue type to create`,
			'Add a type such as Task in the project settings'
		);
	}

	private async request(
		method: string,
		path: string,
		body?: unknown,
		hint?: string
	): Promise<any> {
		const { host, env = process.env, timeoutMs = 60_000 } = this.options;
		const Authorization = jiraAuthorization(env);
		const failed = (status: number | string, message: string, fix = hint) =>
			errorWithHint(
				status === 401
					? ERROR_CODES.AUTHENTICATION_ERROR
					: ERROR_CODES.API_ERROR,
				`Jira request ${method} ${path} failed (${status}): ${message}`,
				fix
			);
		for (let attempt = 0; ; attempt++) {
			let response: Response;
			let raw: string;
			try {
				response = await (this.options.fetch ?? fetch)(
					`https://${host}/rest/api/3/${path}`,
					{
						method,
						headers: {
							Authorization,
							Accept: 'application/json',
							...(body !== undefined && { 'Content-Type': 'application/json' })
						},
						body: body === undefined ? undefined : JSON.stringify(body),
						// Jira's API doesn't redirect; the sign-in goes nowhere else
						redirect: 'error',
						signal: AbortSignal.timeout(timeoutMs)
					}
				);
				raw = await response.text();
			} catch (error) {
				const { message, cause } = error as Error;
				throw failed(
					'no response',
					cause instanceof Error ? cause.message : message,
					`Check your connection, and that https://${host} is your site`
				);
			}
			let data: any = null;
			try {
				data = raw ? JSON.parse(raw) : null;
			} catch {
				// An HTML error page: the status says it
			}
			if (response.ok) return data;

			const { status, headers } = response;
			const retryAfter = Number(headers.get('retry-after'));
			// 429 means not done, so any request can go again
			if (
				(status === 429 || (status === 503 && retryAfter > 0)) &&
				attempt < MAX_RETRIES
			) {
				const wait = retryAfter > 0 ? retryAfter * 1000 : 5000 * 2 ** attempt;
				await (this.options.sleep ?? defaultSleep)(Math.min(wait, MAX_WAIT_MS));
				continue;
			}
			if (status === 401) {
				throw failed(
					status,
					'Jira did not accept JIRA_EMAIL and JIRA_API_TOKEN',
					`The token may be wrong or expired. ${JIRA_SIGN_IN_HINT}`
				);
			}
			throw failed(status, errorText(data) || response.statusText);
		}
	}
}
