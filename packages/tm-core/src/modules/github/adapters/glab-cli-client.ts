/**
 * @fileoverview IssueClient backed by `glab api` (GitLab REST v4).
 *
 * Issue numbers are GitLab's per-project `iid`s. GitLab Free has no issue
 * dependencies or board fields, so those calls throw NOT_IMPLEMENTED; the
 * push skips "blocked by" quietly (Premium support is #1265).
 */

import {
	ERROR_CODES,
	TaskGraphError
} from '../../../common/errors/taskgraph-error.js';
import type { IssueRef, LabelSpec, RemoteIssue, RepoInfo } from '../types.js';
import { apiRequest, defaultSleep, issuePath } from './cli-api.js';
import { glabEnv } from './glab-env.js';
import type {
	CreateIssueInput,
	IssueClient,
	IssueRelations,
	ProjectBoard,
	ProjectIssue,
	UpdateIssueInput
} from './issue-tracker.interface.js';

/** `group/subgroup/project`: segments of letters, digits, `.`, `_` and `-`, never only dots */
const SEGMENT = /^(?!\.+$)[A-Za-z0-9._-]{1,255}$/;

function isGitLabPath(repo: string): boolean {
	const segments = repo.split('/');
	return segments.length >= 2 && segments.every((s) => SEGMENT.test(s));
}

const PAGE_SIZE = 100;

/** The issue types GitLab offers on every tier */
const ISSUE_TYPES = ['issue', 'incident', 'task'];

export interface GlabCliClientOptions {
	/** GitLab host, such as `gitlab.com` */
	hostname: string;
	cwd?: string;
	/** Injectable for tests */
	sleep?: (ms: number) => Promise<void>;
	/** How long one glab call may run; defaults to 60 seconds */
	timeoutMs?: number;
}

interface RawIssue {
	iid: number;
	web_url: string;
	title: string;
	description: string | null;
	labels: string[];
	assignees?: Array<{ username: string }> | null;
	state: 'opened' | 'closed';
	author?: { username: string } | null;
}

function toRemoteIssue(raw: RawIssue): RemoteIssue {
	return {
		number: raw.iid,
		url: raw.web_url,
		title: raw.title,
		body: raw.description ?? '',
		labels: raw.labels,
		assignees: (raw.assignees ?? []).map((a) => a.username.toLowerCase()),
		state: raw.state === 'opened' ? 'open' : 'closed',
		author: raw.author?.username
	};
}

function unsupported(feature: string): never {
	throw new TaskGraphError(
		`GitLab ${feature} aren't supported yet`,
		ERROR_CODES.NOT_IMPLEMENTED
	);
}

export class GlabCliClient implements IssueClient {
	private readonly sleep: (ms: number) => Promise<void>;
	/** URL-encoded project path, the `:id` in every project route */
	private readonly id: string;
	private readonly userIds = new Map<string, number>();

	constructor(
		private readonly repo: string,
		private readonly options: GlabCliClientOptions
	) {
		if (!isGitLabPath(repo)) {
			throw new TaskGraphError(
				`Invalid GitLab project "${repo}", expected group/project`,
				ERROR_CODES.INVALID_INPUT
			);
		}
		this.id = encodeURIComponent(repo);
		this.sleep = options.sleep ?? defaultSleep;
	}

	async getRepo(): Promise<RepoInfo> {
		const { data } = await this.request('GET', `projects/${this.id}`);
		return {
			fullName: data.path_with_namespace,
			url: data.web_url,
			defaultBranch: data.default_branch ?? undefined
		};
	}

	async getViewer(): Promise<string> {
		const { data } = await this.request('GET', 'user');
		return data.username;
	}

	async listIssues(
		label?: string,
		state: 'open' | 'all' = 'all'
	): Promise<RemoteIssue[]> {
		const filter = label ? `labels=${encodeURIComponent(label)}&` : '';
		const raw = await this.pages<RawIssue>(
			`projects/${this.id}/issues?${filter}state=${state === 'open' ? 'opened' : 'all'}`
		);
		return raw.map(toRemoteIssue);
	}

	async getIssue(number: IssueRef): Promise<RemoteIssue> {
		const { data } = await this.request(
			'GET',
			`projects/${this.id}/${issuePath(number)}`
		);
		return toRemoteIssue(data);
	}

	async createIssue(input: CreateIssueInput): Promise<RemoteIssue> {
		const { data } = await this.request('POST', `projects/${this.id}/issues`, {
			title: input.title,
			description: input.body,
			labels: input.labels.join(','),
			...(input.assignees?.length && {
				assignee_ids: await this.idsOf(input.assignees)
			}),
			...(input.milestone !== undefined && { milestone_id: input.milestone }),
			...(input.type && { issue_type: input.type })
		});
		return toRemoteIssue(data);
	}

	/** GitLab has no close reason: `stateReason` is dropped */
	async updateIssue(
		number: IssueRef,
		input: UpdateIssueInput
	): Promise<RemoteIssue> {
		const { data } = await this.request(
			'PUT',
			`projects/${this.id}/${issuePath(number)}`,
			{
				...(input.title !== undefined && { title: input.title }),
				...(input.body !== undefined && { description: input.body }),
				...(input.labels && { labels: input.labels.join(',') }),
				...(input.state && {
					state_event: input.state === 'closed' ? 'close' : 'reopen'
				})
			}
		);
		return toRemoteIssue(data);
	}

	async changeAssignees(
		number: IssueRef,
		change: 'add' | 'remove',
		logins: string[]
	): Promise<RemoteIssue> {
		const issue = await this.getIssue(number);
		const wanted = new Set(logins.map((l) => l.toLowerCase()));
		const next =
			change === 'add'
				? // The new one first: GitLab Free keeps only the first
					[...new Set([...wanted, ...issue.assignees])]
				: issue.assignees.filter((a) => !wanted.has(a));
		const { data } = await this.request(
			'PUT',
			`projects/${this.id}/${issuePath(number)}`,
			// An empty list clears every assignee; `[0]` is GitLab's way to say so
			{ assignee_ids: next.length ? await this.idsOf(next) : [0] }
		);
		return toRemoteIssue(data);
	}

	/** By milestone id, which is what an issue's `milestone_id` takes */
	async listMilestones(): Promise<Array<{ number: number; title: string }>> {
		const raw = await this.pages<{ id: number; title: string }>(
			`projects/${this.id}/milestones?state=all`
		);
		return raw.map(({ id, title }) => ({ number: id, title }));
	}

	async listIssueTypes(): Promise<string[]> {
		return ISSUE_TYPES;
	}

	async ensureLabels(labels: LabelSpec[]): Promise<void> {
		const existing = new Set(
			(await this.pages<{ name: string }>(`projects/${this.id}/labels?`)).map(
				(l) => l.name.toLowerCase()
			)
		);
		for (const label of labels) {
			const key = label.name.toLowerCase();
			if (existing.has(key)) continue;
			existing.add(key);
			await this.request('POST', `projects/${this.id}/labels`, {
				name: label.name,
				color: `#${label.color}`,
				description: label.description
			});
		}
	}

	async getBlockedBy(): Promise<Map<number, IssueRelations>> {
		return unsupported('"blocked by" links');
	}

	async getClosingPullRequests(
		numbers: number[]
	): Promise<Map<number, number[]>> {
		const closing = new Map<number, number[]>();
		for (const n of new Set(numbers)) {
			if (!Number.isSafeInteger(n) || n <= 0) continue;
			const { data } = await this.request(
				'GET',
				`projects/${this.id}/${issuePath(n)}/closed_by`
			);
			const open = (data as Array<{ iid: number; state: string }>)
				.filter((mr) => mr.state === 'opened')
				.map((mr) => mr.iid);
			if (open.length > 0) closing.set(n, open);
		}
		return closing;
	}

	async changeBlockedBy(): Promise<void> {
		unsupported('"blocked by" links');
	}

	async getProject(): Promise<ProjectBoard | null> {
		return unsupported('project boards');
	}

	async getProjectItems(): Promise<Map<number, ProjectIssue>> {
		return unsupported('project boards');
	}

	async addToProject(): Promise<string> {
		return unsupported('project boards');
	}

	async setProjectField(): Promise<void> {
		unsupported('project boards');
	}

	/** User ids for usernames; an unknown username fails the call */
	private async idsOf(usernames: string[]): Promise<number[]> {
		const ids: number[] = [];
		for (const username of usernames) {
			let id = this.userIds.get(username);
			if (id === undefined) {
				const { data } = await this.request(
					'GET',
					`users?username=${encodeURIComponent(username)}`
				);
				id = (data as Array<{ id: number }>)[0]?.id;
				if (id === undefined) {
					throw new TaskGraphError(
						`No GitLab user "${username}"`,
						ERROR_CODES.INVALID_INPUT
					);
				}
				this.userIds.set(username, id);
			}
			ids.push(id);
		}
		return ids;
	}

	/** Every page of a list route; `path` ends in `?` or a query */
	private async pages<T>(path: string): Promise<T[]> {
		const sep = path.endsWith('?') ? '' : '&';
		const items: T[] = [];
		for (let page = 1; ; page++) {
			const { data } = await this.request(
				'GET',
				`${path}${sep}per_page=${PAGE_SIZE}&page=${page}`
			);
			items.push(...(data as T[]));
			if ((data as T[]).length < PAGE_SIZE) return items;
		}
	}

	private request(method: string, path: string, body?: unknown) {
		return apiRequest(
			{
				command: 'glab',
				tracker: 'GitLab',
				repo: this.repo,
				hostname: this.options.hostname,
				extraArgs: [`--hostname=${this.options.hostname}`],
				bodyArgs: ['--header=Content-Type: application/json'],
				env: glabEnv(this.options.hostname),
				cwd: this.options.cwd,
				timeoutMs: this.options.timeoutMs,
				sleep: this.sleep
			},
			method,
			path,
			body
		);
	}
}
