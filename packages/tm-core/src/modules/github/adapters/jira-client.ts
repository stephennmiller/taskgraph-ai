/**
 * @fileoverview IssueClient for Jira Cloud's REST API v3.
 *
 * Jira differs from GitHub in four ways this hides: status changes go
 * through the project's workflow (jira-status.ts), bodies are ADF
 * (jira-adf.ts), the marker line is kept as an issue property, and a search
 * can miss what was written moments ago. Milestones and boards throw
 * NOT_IMPLEMENTED.
 */

import { TASK_PRIORITIES } from '../../../common/constants/index.js';
import {
	ERROR_CODES,
	errorWithHint,
	TaskGraphError
} from '../../../common/errors/taskgraph-error.js';
import type { TaskPriority, TaskStatus } from '../../../common/types/index.js';
import {
	markerFor,
	ownedPrefixes,
	parseMarker
} from '../services/issue-renderer.js';
import { statusFromIssue } from '../services/issue-status.js';
import type { IssueRef, RemoteIssue, RepoInfo } from '../types.js';
import type {
	CreateIssueInput,
	IssueClient,
	IssueRelations,
	UpdateIssueInput
} from './issue-tracker.interface.js';
import { type AdfNode, adfToMarkdown, markdownToAdf } from './jira-adf.js';
import {
	JiraApi,
	type JiraApiOptions,
	refusedFields,
	statusOfFailure
} from './jira-api.js';
import { assertProjectKey, type JiraConfig } from './jira-config.js';
import { JiraLinks } from './jira-links.js';
import { assigneeNameOf, JiraPeople, type JiraUser } from './jira-people.js';
import { type JiraPriority, pickPriority } from './jira-priority.js';
import {
	type JiraStatus,
	type JiraTransition,
	pickTransition,
	taskStatusOf,
	transitionFields
} from './jira-status.js';

/** The issue property that holds the marker's tag and task ID */
const PROPERTY = 'taskgraph';
const FIELDS = [
	'summary',
	'description',
	'labels',
	'status',
	'creator',
	'assignee'
];
const PAGE_SIZE = 100;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/;

export interface JiraClientOptions
	extends JiraApiOptions,
		Omit<JiraConfig, 'host' | 'project'> {
	/** `github.labelPrefix`; labels with it are push's */
	labelPrefix: string;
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
		assignee?: JiraUser | null;
	};
	properties?: Record<string, unknown>;
}

interface RawProject {
	id: string;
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

export class JiraClient implements IssueClient {
	private project?: Promise<RawProject>;
	private account?: Promise<JiraUser>;
	private priorities?: Promise<JiraPriority[]>;
	private readonly api: JiraApi;
	private readonly links: JiraLinks;
	private readonly people: JiraPeople;
	/** What writes left out, one line each */
	readonly notes = new Set<string>();

	constructor(
		private readonly key: string,
		private readonly options: JiraClientOptions
	) {
		assertProjectKey(key);
		this.api = new JiraApi(options);
		this.links = new JiraLinks(this.api);
		this.people = new JiraPeople(this.api, key);
	}

	/** Under the project's current key: Jira still finds it by an old one */
	async getRepo(): Promise<RepoInfo> {
		const { key } = await this.readProject();
		return {
			fullName: key,
			url: `https://${this.options.host}/browse/${key}`
		};
	}

	async getViewer(): Promise<string> {
		return (await this.myself()).accountId;
	}

	/** The signed-in account as a task's assignee */
	async viewerName(): Promise<string> {
		return assigneeNameOf(await this.myself());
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
			const page = await this.api.request('POST', 'search/jql', {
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
			const fresh = await this.api.request('POST', 'issue/bulkfetch', {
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
	 * an update moves it, so a workflow that refuses can't lose the issue.
	 * Its assignee is left to changeAssignees, which no create screen limits
	 */
	async createIssue(input: CreateIssueInput): Promise<RemoteIssue> {
		const type = await this.issueType(input.type);
		const fields = {
			summary: summaryOf(input.title),
			labels: this.withStatus(input.labels, 'pending'),
			description: this.description(input.body)
		};
		const properties = this.properties(input.body);
		const { id, key } = await this.withPriority(
			this.labelled('priority', input.labels),
			(priority) =>
				this.api.request('POST', 'issue', {
					fields: {
						...this.options.fields,
						project: { key: this.key },
						issuetype: { id: type },
						...fields,
						...priority
					},
					properties
				})
		).catch((error) => {
			const field = refusedFields(error).find((f) => !(f in fields));
			if (!field) throw error;
			throw Object.assign(error, {
				hint: `Give the field a fixed value in .taskgraph/config.json, such as "jira": { "fields": { ${JSON.stringify(field)}: { "value": "Web" } } }, or make it optional in the Jira project`
			});
		});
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
			this.labelled('status', input.labels) === 'pending' &&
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
		// Only a change made here is sent: one made in Jira stays
		const priority = this.labelled('priority', labels);
		const reprioritized =
			priority !== this.labelled('priority', fields.labels ?? []);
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
		await this.withPriority(reprioritized ? priority : undefined, (sent) =>
			this.api.request('PUT', path, {
				fields: {
					labels: fields.labels,
					...(input.title !== undefined && { summary: fields.summary }),
					...(input.body !== undefined && { description: fields.description }),
					...sent
				},
				...(input.body !== undefined && {
					properties: this.properties(input.body)
				})
			})
		);
		return this.toRemote(raw);
	}

	async listIssueTypes(): Promise<string[]> {
		return (await this.issueTypes()).map((t) => t.name);
	}

	/** Jira makes a label when an issue first carries it */
	async ensureLabels(): Promise<void> {}

	unassignable(names: string[]): Promise<Map<string, string>> {
		return this.people.unassignable(names);
	}

	/** An issue has one assignee: adding one replaces whoever it had */
	async changeAssignees(
		issue: IssueRef,
		change: 'add' | 'remove',
		[name]: string[]
	): Promise<RemoteIssue> {
		const path = issuePath(issue);
		const raw = await this.readIssue(path);
		const assign = (accountId: string | null) =>
			this.api.request('PUT', `${path}/assignee`, { accountId });
		if (change === 'add') {
			await assign(await this.people.accountOf(name));
			// By the name it was given, which can be an email Jira doesn't show
			return { ...this.toRemote(raw), assignees: [name] };
		}
		const { assignee } = raw.fields;
		if (assignee && (await this.people.is(assignee, name))) {
			try {
				await assign(null);
				raw.fields.assignee = null;
			} catch (error) {
				const status = statusOfFailure(error);
				if (status !== 400 && status !== 403) throw error;
				this.notes.add(
					`${raw.key} is still assigned to ${assigneeNameOf(assignee)}: ${(error as Error).message}`
				);
			}
		}
		return this.toRemote(raw);
	}

	getBlockedBy(numbers: IssueRef[]): Promise<Map<IssueRef, IssueRelations>> {
		return this.links.blockedBy(numbers);
	}

	changeBlockedBy(
		change: 'add' | 'remove',
		issueId: string,
		blockingIssueId: string
	): Promise<void> {
		return this.links.change(change, issueId, blockingIssueId);
	}

	listMilestones = lacks('milestones');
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
		const { transitions } = await this.api.request(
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
		await this.api
			.request('POST', `${path}/transitions`, {
				transition: { id: transition.id },
				...(required && { fields: required })
			})
			.catch((error) => {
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
	 * Send a write with the task's priority, or without it when the project
	 * has none by that name or its screen lacks the field
	 */
	private async withPriority<T>(
		wanted: string | undefined,
		send: (fields: { priority?: { id: string } }) => Promise<T>
	): Promise<T> {
		const id = wanted && (await this.priorityId(wanted));
		if (!id) return send({});
		try {
			return await send({ priority: { id } });
		} catch (error) {
			// Refused whole, so nothing was written
			if (!refusedFields(error).includes('priority')) throw error;
			this.notes.add(
				`Priority is not set in ${this.key}: its issue screen doesn't have the field`
			);
			return send({});
		}
	}

	private async priorityId(wanted: string): Promise<string | undefined> {
		if (!TASK_PRIORITIES.includes(wanted as TaskPriority)) return undefined;
		this.priorities ??= this.readProject()
			.then(({ id }) =>
				this.api.request('GET', `priority/search?projectId=${id}`)
			)
			.then((page) => page.values);
		let offered: JiraPriority[];
		try {
			offered = await this.priorities;
		} catch (error) {
			const status = statusOfFailure(error);
			if (status !== 400 && status !== 403 && status !== 404) throw error;
			this.notes.add(
				`Priority is not set in ${this.key}: ${(error as Error).message}`
			);
			return undefined;
		}
		const names = this.options.priorities;
		const picked = pickPriority(wanted as TaskPriority, offered, names);
		if (!picked) {
			this.notes.add(
				`Priority ${wanted} is not set in ${this.key}, which has ${offered.map((p) => p.name).join(', ') || 'no priorities'}. Name one in jira.priorities in .taskgraph/config.json`
			);
		}
		return picked?.id;
	}

	/**
	 * What one of push's `status` or `priority` labels says, undefined for
	 * another label. The default prefix counts too, until push relabels it
	 */
	private labelValue(
		kind: 'status' | 'priority',
		label: string
	): string | undefined {
		const start = ownedPrefixes(this.options.labelPrefix)
			.map((prefix) => `${prefix}:${kind}/`.toLowerCase())
			.find((s) => label.toLowerCase().startsWith(s));
		return start && label.slice(start.length);
	}

	/** The labels' status or priority */
	private labelled(
		kind: 'status' | 'priority',
		labels: string[]
	): string | undefined {
		return labels.map((l) => this.labelValue(kind, l)).find(Boolean);
	}

	private statusOf({ fields }: RawIssue): TaskStatus {
		return taskStatusOf(
			fields.status,
			this.labelled('status', fields.labels ?? []) as TaskStatus | undefined,
			this.options.statuses
		);
	}

	/** The labels with `status` as the one status label, closed or not */
	private withStatus(labels: string[], status: TaskStatus): string[] {
		return [
			...labels.filter((l) => !this.labelValue('status', l)),
			`${this.options.labelPrefix}:status/${status}`
		];
	}

	private toRemote(raw: RawIssue): RemoteIssue {
		const status = this.statusOf(raw);
		const closed = status === 'done' || status === 'cancelled';
		const body = adfToMarkdown(raw.fields.description);
		const { assignee } = raw.fields;
		const name = assignee && assigneeNameOf(assignee);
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
			assignees: name ? [name] : [],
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
		return this.api.request(
			'GET',
			`${path}?fields=${FIELDS.join(',')}&properties=${PROPERTY}`
		);
	}

	private myself(): Promise<JiraUser> {
		this.account ??= this.api.request('GET', 'myself');
		return this.account;
	}

	private readProject(): Promise<RawProject> {
		this.project ??= this.api.request(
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
}
