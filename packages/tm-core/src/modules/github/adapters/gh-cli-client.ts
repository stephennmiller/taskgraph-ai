/**
 * @fileoverview GitHubClient backed by `gh api`.
 *
 * Every call goes through `runGh` (execFile with an argument array). Request
 * bodies are written to stdin (`--input -`), never put on the command line, so
 * titles and bodies can contain any characters without shell interpretation.
 */

import {
	ERROR_CODES,
	TaskGraphError
} from '../../../common/errors/taskgraph-error.js';
import { runGh } from '../../../common/utils/git-utils.js';
import type { LabelSpec, RemoteIssue, RepoInfo } from '../types.js';
import type {
	BoardField,
	CreateIssueInput,
	GitHubClient,
	IssueRelations,
	ProjectBoard,
	ProjectIssue,
	UpdateIssueInput
} from './github-client.interface.js';

/**
 * GitHub `owner/name`.
 *
 * An owner has no dots, so it cannot be `.` or `..`. Underscores and loose
 * hyphens stay allowed: Enterprise Managed User logins end in `_shortcode`,
 * and some older logins break today's hyphen rules.
 * A repository name is 1-100 characters from `[A-Za-z0-9._-]`, is not
 * only dots, and does not end in `.git`.
 */
const OWNER_PATTERN = /^[A-Za-z0-9_-]+$/;
const NAME_PATTERN = /^(?!\.+$)(?!.*\.git$)[A-Za-z0-9._-]{1,100}$/i;

function isGitHubRepo(repo: string): boolean {
	const slash = repo.indexOf('/');
	if (slash < 1 || repo.includes('/', slash + 1)) return false;
	return (
		OWNER_PATTERN.test(repo.slice(0, slash)) &&
		NAME_PATTERN.test(repo.slice(slash + 1))
	);
}

const PAGE_SIZE = 100;
const MAX_RETRIES = 3;
const MAX_WAIT_MS = 120_000;
/** Issues read per GraphQL query */
const GRAPHQL_BATCH = 50;

export interface GhCliClientOptions {
	cwd?: string;
	/** Injectable for tests */
	sleep?: (ms: number) => Promise<void>;
	/** How long one gh call may run; defaults to 60 seconds */
	timeoutMs?: number;
}

interface GhResponse {
	status: number;
	headers: Record<string, string>;
	data: any;
}

interface RawIssue {
	number: number;
	html_url: string;
	title: string;
	body: string | null;
	labels: Array<{ name: string } | string>;
	assignees?: Array<{ login: string }> | null;
	state: 'open' | 'closed';
	state_reason?: 'completed' | 'not_planned' | 'reopened' | null;
	pull_request?: unknown;
	user?: { login: string } | null;
	author_association?: string;
}

const defaultSleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

function toRemoteIssue(raw: RawIssue): RemoteIssue {
	return {
		number: raw.number,
		url: raw.html_url,
		title: raw.title,
		body: raw.body ?? '',
		labels: raw.labels.map((l) => (typeof l === 'string' ? l : l.name)),
		assignees: (raw.assignees ?? []).map((a) => a.login.toLowerCase()),
		state: raw.state,
		stateReason:
			raw.state_reason === 'completed' || raw.state_reason === 'not_planned'
				? raw.state_reason
				: undefined,
		author: raw.user?.login,
		authorAssociation: raw.author_association
	};
}

/** Split `gh api -i` output into status, headers and JSON body */
function parseResponse(stdout: string): GhResponse {
	let rest = stdout;
	let status = 0;
	let headers: Record<string, string> = {};
	// A redirect can put several header blocks in front of the body
	while (rest.startsWith('HTTP/')) {
		const split = rest.search(/\r?\n\r?\n/);
		const head = split === -1 ? rest : rest.slice(0, split);
		const [statusLine, ...headerLines] = head.split(/\r?\n/);
		status = Number(statusLine.split(' ')[1]);
		headers = {};
		for (const line of headerLines) {
			const idx = line.indexOf(':');
			if (idx > 0) {
				headers[line.slice(0, idx).trim().toLowerCase()] = line
					.slice(idx + 1)
					.trim();
			}
		}
		rest = split === -1 ? '' : rest.slice(split).replace(/^\r?\n\r?\n/, '');
	}
	let data: any = null;
	if (rest.trim()) {
		try {
			data = JSON.parse(rest);
		} catch {
			data = rest;
		}
	}
	return { status, headers, data };
}

export class GhCliClient implements GitHubClient {
	private readonly sleep: (ms: number) => Promise<void>;

	constructor(
		private readonly repo: string,
		private readonly options: GhCliClientOptions = {}
	) {
		if (!isGitHubRepo(repo)) {
			throw new TaskGraphError(
				`Invalid repository "${repo}", expected owner/name`,
				ERROR_CODES.INVALID_INPUT
			);
		}
		this.sleep = options.sleep ?? defaultSleep;
	}

	async getRepo(): Promise<RepoInfo> {
		const { data } = await this.request('GET', `repos/${this.repo}`);
		return {
			fullName: data.full_name,
			url: data.html_url,
			defaultBranch: data.default_branch
		};
	}

	async getViewer(): Promise<string> {
		const { data } = await this.request('GET', 'user');
		return data.login;
	}

	async listIssues(
		label?: string,
		state: 'open' | 'all' = 'all'
	): Promise<RemoteIssue[]> {
		const issues: RemoteIssue[] = [];
		const filter = label ? `labels=${encodeURIComponent(label)}&` : '';
		for (let page = 1; ; page++) {
			const query = `${filter}state=${state}&per_page=${PAGE_SIZE}&page=${page}`;
			const { data } = await this.request(
				'GET',
				`repos/${this.repo}/issues?${query}`
			);
			const batch = data as RawIssue[];
			issues.push(...batch.filter((i) => !i.pull_request).map(toRemoteIssue));
			if (batch.length < PAGE_SIZE) return issues;
		}
	}

	async getIssue(number: number): Promise<RemoteIssue> {
		const { data } = await this.request(
			'GET',
			`repos/${this.repo}/issues/${number}`
		);
		return toRemoteIssue(data);
	}

	async createIssue(input: CreateIssueInput): Promise<RemoteIssue> {
		const { data } = await this.request(
			'POST',
			`repos/${this.repo}/issues`,
			input
		);
		return toRemoteIssue(data);
	}

	async updateIssue(
		number: number,
		input: UpdateIssueInput
	): Promise<RemoteIssue> {
		const { stateReason, ...rest } = input;
		const body = stateReason ? { ...rest, state_reason: stateReason } : rest;
		const { data } = await this.request(
			'PATCH',
			`repos/${this.repo}/issues/${number}`,
			body
		);
		return toRemoteIssue(data);
	}

	async changeAssignees(
		number: number,
		change: 'add' | 'remove',
		logins: string[]
	): Promise<RemoteIssue> {
		const { data } = await this.request(
			change === 'add' ? 'POST' : 'DELETE',
			`repos/${this.repo}/issues/${number}/assignees`,
			{ assignees: logins }
		);
		return toRemoteIssue(data);
	}

	async listMilestones(): Promise<Array<{ number: number; title: string }>> {
		const milestones: Array<{ number: number; title: string }> = [];
		for (let page = 1; ; page++) {
			const { data } = await this.request(
				'GET',
				`repos/${this.repo}/milestones?state=all&per_page=${PAGE_SIZE}&page=${page}`
			);
			const batch = data as Array<{ number: number; title: string }>;
			milestones.push(...batch.map(({ number, title }) => ({ number, title })));
			if (batch.length < PAGE_SIZE) return milestones;
		}
	}

	async listIssueTypes(): Promise<string[]> {
		const { data } = await this.request(
			'GET',
			`repos/${this.repo}/issue-types`
		);
		return (data as Array<{ name: string }>).map((t) => t.name);
	}

	async ensureLabels(labels: LabelSpec[]): Promise<void> {
		const existing = new Set<string>();
		for (let page = 1; ; page++) {
			const { data } = await this.request(
				'GET',
				`repos/${this.repo}/labels?per_page=${PAGE_SIZE}&page=${page}`
			);
			for (const l of data as Array<{ name: string }>) {
				existing.add(l.name.toLowerCase());
			}
			if ((data as unknown[]).length < PAGE_SIZE) break;
		}
		for (const label of labels) {
			const key = label.name.toLowerCase();
			if (existing.has(key)) continue;
			existing.add(key);
			await this.request('POST', `repos/${this.repo}/labels`, label);
		}
	}

	async getBlockedBy(numbers: number[]): Promise<Map<number, IssueRelations>> {
		const issues = await this.readIssues(
			numbers,
			'id blockedBy(first: 100) { nodes { id } }'
		);
		const relations = new Map<number, IssueRelations>();
		for (const [n, issue] of issues) {
			relations.set(n, {
				id: issue.id,
				blockedBy: issue.blockedBy.nodes.map((b: { id: string }) => b.id)
			});
		}
		return relations;
	}

	async getClosingPullRequests(
		numbers: number[]
	): Promise<Map<number, number[]>> {
		// Open by default (includeClosedPrs: false); state is checked anyway
		const issues = await this.readIssues(
			numbers,
			'closedByPullRequestsReferences(first: 10) { nodes { number state } }'
		);
		const closing = new Map<number, number[]>();
		for (const [n, issue] of issues) {
			const open = (issue.closedByPullRequestsReferences?.nodes ?? [])
				.filter((pr: { state: string }) => pr.state === 'OPEN')
				.map((pr: { number: number }) => pr.number);
			if (open.length > 0) closing.set(n, open);
		}
		return closing;
	}

	/**
	 * `selection` on each issue, by number, one aliased field per issue so a
	 * batch is one call; an issue that doesn't exist is left out
	 */
	private async readIssues(
		numbers: number[],
		selection: string
	): Promise<Map<number, any>> {
		const [owner, name] = this.repo.split('/');
		// Numbers come from tasks.json; only positive integers go into the query
		const valid = [
			...new Set(numbers.filter((n) => Number.isSafeInteger(n) && n > 0))
		];
		const issues = new Map<number, any>();
		for (let i = 0; i < valid.length; i += GRAPHQL_BATCH) {
			const batch = valid.slice(i, i + GRAPHQL_BATCH);
			const fields = batch
				.map((n) => `i${n}: issue(number: ${n}) { ${selection} }`)
				.join(' ');
			const data = await this.graphql(
				`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
				{ owner, name }
			);
			for (const n of batch) {
				const issue = data?.repository?.[`i${n}`];
				if (issue) issues.set(n, issue);
			}
		}
		return issues;
	}

	async changeBlockedBy(
		change: 'add' | 'remove',
		issueId: string,
		blockingIssueId: string
	): Promise<void> {
		const mutation = change === 'add' ? 'addBlockedBy' : 'removeBlockedBy';
		const input =
			change === 'add' ? 'AddBlockedByInput' : 'RemoveBlockedByInput';
		await this.graphql(
			`mutation($input: ${input}!) { ${mutation}(input: $input) { clientMutationId } }`,
			{ input: { issueId, blockingIssueId } }
		);
	}

	async getProject(
		owner: string,
		number: number,
		fieldNames: Record<BoardField, string>
	): Promise<ProjectBoard | null> {
		const field = (alias: BoardField) =>
			`${alias}: field(name: $${alias}) { ... on ProjectV2SingleSelectField { id options { id name } } }`;
		// The owner is a user or an organization; the other one answers NOT_FOUND
		const data = await this.graphql(
			`query($owner: String!, $number: Int!, $status: String!, $priority: String!) { user(login: $owner) { projectV2(number: $number) { ...board } } organization(login: $owner) { projectV2(number: $number) { ...board } } } fragment board on ProjectV2 { id ${field('status')} ${field('priority')} }`,
			{ owner, number, ...fieldNames }
		);
		const project =
			data?.user?.projectV2 ?? data?.organization?.projectV2 ?? null;
		if (!project) return null;
		const fields: ProjectBoard['fields'] = {};
		for (const kind of ['status', 'priority'] as const) {
			// A field of another type matches no fragment and comes back empty
			if (project[kind]?.id) fields[kind] = project[kind];
		}
		return { id: project.id, fields };
	}

	async getProjectItems(
		numbers: number[],
		projectId: string,
		fieldNames: Record<BoardField, string>
	): Promise<Map<number, ProjectIssue>> {
		const [owner, name] = this.repo.split('/');
		const valid = [
			...new Set(numbers.filter((n) => Number.isSafeInteger(n) && n > 0))
		];
		const value = (alias: BoardField) =>
			`${alias}: fieldValueByName(name: $${alias}) { ... on ProjectV2ItemFieldSingleSelectValue { optionId } }`;
		const issues = new Map<number, ProjectIssue>();
		for (let i = 0; i < valid.length; i += GRAPHQL_BATCH) {
			const batch = valid.slice(i, i + GRAPHQL_BATCH);
			const fields = batch.map((n) => `i${n}: issue(number: ${n}) { ...item }`);
			const data = await this.graphql(
				`query($owner: String!, $name: String!, $status: String!, $priority: String!) { repository(owner: $owner, name: $name) { ${fields.join(' ')} } } fragment item on Issue { id projectItems(first: 100) { nodes { id project { id } ${value('status')} ${value('priority')} } } }`,
				{ owner, name, ...fieldNames }
			);
			for (const n of batch) {
				const issue = data?.repository?.[`i${n}`];
				if (!issue) continue;
				const item = issue.projectItems.nodes.find(
					(node: { project: { id: string } }) => node.project.id === projectId
				);
				issues.set(n, {
					id: issue.id,
					...(item && {
						item: {
							id: item.id,
							status: item.status?.optionId ?? undefined,
							priority: item.priority?.optionId ?? undefined
						}
					})
				});
			}
		}
		return issues;
	}

	async addToProject(projectId: string, contentId: string): Promise<string> {
		const data = await this.graphql(
			'mutation($input: AddProjectV2ItemByIdInput!) { addProjectV2ItemById(input: $input) { item { id } } }',
			{ input: { projectId, contentId } }
		);
		return data.addProjectV2ItemById.item.id;
	}

	async setProjectField(
		projectId: string,
		itemId: string,
		fieldId: string,
		optionId: string
	): Promise<void> {
		await this.graphql(
			'mutation($input: UpdateProjectV2ItemFieldValueInput!) { updateProjectV2ItemFieldValue(input: $input) { clientMutationId } }',
			{
				input: {
					projectId,
					itemId,
					fieldId,
					value: { singleSelectOptionId: optionId }
				}
			}
		);
	}

	/**
	 * A GraphQL call. GitHub answers errors with status 200 and an `errors`
	 * list; NOT_FOUND (an issue number that doesn't exist) leaves that field
	 * null, any other error throws
	 */
	private async graphql(
		query: string,
		variables: Record<string, unknown>
	): Promise<any> {
		const { data } = await this.request('POST', 'graphql', {
			query,
			variables
		});
		const errors: Array<{ type?: string; message?: string }> =
			data?.errors ?? [];
		if (!data?.data || errors.some((e) => e.type !== 'NOT_FOUND')) {
			const message =
				errors.map((e) => e.message).join('; ') || 'no data returned';
			throw new TaskGraphError(
				`GitHub GraphQL request failed: ${message}`,
				ERROR_CODES.API_ERROR,
				{ operation: 'gh-api', resource: 'graphql' }
			);
		}
		return data.data;
	}

	private async request(
		method: string,
		path: string,
		body?: unknown
	): Promise<GhResponse> {
		const args = ['api', '-i', '-X', method, path];
		if (body !== undefined) args.push('--input', '-');
		const input = body === undefined ? undefined : JSON.stringify(body);

		for (let attempt = 0; ; attempt++) {
			const { stdout, stderr } = await runGh(args, {
				cwd: this.options.cwd,
				input,
				timeoutMs: this.options.timeoutMs
			});
			const response = parseResponse(stdout);
			if (response.status > 0 && response.status < 400) return response;

			const retryAfter = Number(response.headers['retry-after']);
			const rateLimited = response.status === 403 || response.status === 429;
			if (rateLimited && retryAfter > 0 && attempt < MAX_RETRIES) {
				await this.sleep(Math.min(retryAfter * 1000, MAX_WAIT_MS));
				continue;
			}

			const message =
				(response.data && response.data.message) ||
				stderr.trim() ||
				'gh failed';
			throw new TaskGraphError(
				`GitHub request ${method} ${path} failed (${response.status || 'no response'}): ${message}`,
				ERROR_CODES.API_ERROR,
				{ operation: 'gh-api', resource: path }
			);
		}
	}
}
