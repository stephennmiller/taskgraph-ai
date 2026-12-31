/**
 * @fileoverview In-memory GitHub client and task builder shared by the
 * GitHub sync integration tests.
 */

import type { Task } from '../../../src/common/types/index.js';
import type {
	BoardField,
	CreateIssueInput,
	IssueClient,
	ProjectBoard,
	UpdateIssueInput
} from '../../../src/modules/github/adapters/issue-tracker.interface.js';
import type {
	IssueRef,
	RemoteIssue
} from '../../../src/modules/github/types.js';

export const REPO = 'acme/app';

export class FakeGitHub implements IssueClient {
	issues: RemoteIssue[] = [];
	/** "Blocked by" relationships by node id (`I<number>`, or any id for another repo's issue) */
	blockedBy = new Map<string, Set<string>>();
	/** Answer getBlockedBy as a GitHub without issue dependencies does */
	noDependencies = false;
	relationWrites = 0;
	/** The project board; null answers as a board that can't be found */
	board: ProjectBoard | null = null;
	/** Board items by issue number, with each field's option id */
	items = new Map<
		IssueRef,
		{ id: string } & Partial<Record<BoardField, string>>
	>();
	boardWrites = 0;
	async getRepo() {
		return {
			fullName: REPO,
			url: `https://github.com/${REPO}`,
			defaultBranch: 'main'
		};
	}
	async getViewer() {
		return 'octocat';
	}
	async listIssues(label?: string, state: 'open' | 'all' = 'all') {
		return this.issues
			.filter((i) => !label || i.labels.includes(label))
			.filter((i) => state === 'all' || i.state === 'open')
			.map((i) => ({ ...i }));
	}
	async getIssue(number: number) {
		const issue = this.issues.find((i) => i.number === number);
		if (!issue) throw new Error(`GitHub API error (404): no issue ${number}`);
		return { ...issue };
	}
	async createIssue(input: CreateIssueInput) {
		const number = this.issues.length + 1;
		const issue: RemoteIssue = {
			number,
			url: `https://github.com/${REPO}/issues/${number}`,
			state: 'open',
			// The pusher has access to the repo
			authorAssociation: 'OWNER',
			...input,
			// GitHub matches logins case-insensitively; the client lowercases them
			assignees: (input.assignees ?? []).map((a) => a.toLowerCase())
		};
		this.issues.push(issue);
		return { ...issue };
	}
	async updateIssue(number: number, input: UpdateIssueInput) {
		const issue = this.issues.find((i) => i.number === number);
		if (!issue) throw new Error(`no issue ${number}`);
		Object.assign(issue, input);
		return { ...issue };
	}
	async changeAssignees(
		number: number,
		change: 'add' | 'remove',
		logins: string[]
	) {
		const issue = this.issues.find((i) => i.number === number);
		if (!issue) throw new Error(`no issue ${number}`);
		const lower = logins.map((l) => l.toLowerCase());
		issue.assignees =
			change === 'add'
				? [...new Set([...issue.assignees, ...lower])]
				: issue.assignees.filter((a) => !lower.includes(a));
		return { ...issue };
	}
	async listMilestones() {
		return [];
	}
	async listIssueTypes() {
		return [];
	}
	async ensureLabels() {}
	async getBlockedBy(numbers: IssueRef[]) {
		if (this.noDependencies) {
			throw new Error("Field 'blockedBy' doesn't exist on type 'Issue'");
		}
		const found = this.issues.filter((i) => numbers.includes(i.number));
		return new Map(
			found.map((i) => [
				i.number,
				{
					id: `I${i.number}`,
					blockedBy: [...(this.blockedBy.get(`I${i.number}`) ?? [])]
				}
			])
		);
	}
	/** Open pull requests that close each issue, by issue number (#1227) */
	closing = new Map<IssueRef, number[]>();
	async getClosingPullRequests(numbers: IssueRef[]) {
		return new Map([...this.closing].filter(([n]) => numbers.includes(n)));
	}
	async changeBlockedBy(
		change: 'add' | 'remove',
		issueId: string,
		blockingIssueId: string
	) {
		this.relationWrites++;
		const set = this.blockedBy.get(issueId) ?? new Set<string>();
		if (change === 'add') set.add(blockingIssueId);
		else set.delete(blockingIssueId);
		this.blockedBy.set(issueId, set);
	}
	async getProject() {
		return this.board;
	}
	async getProjectItems(numbers: IssueRef[]) {
		const found = this.issues.filter((i) => numbers.includes(i.number));
		return new Map(
			found.map((i) => {
				const item = this.items.get(i.number);
				return [
					i.number,
					{ id: `I${i.number}`, ...(item && { item: { ...item } }) }
				];
			})
		);
	}
	async addToProject(_projectId: string, contentId: string) {
		this.boardWrites++;
		const number = Number(contentId.slice(1));
		this.items.set(number, { id: `PVTI_${number}` });
		return `PVTI_${number}`;
	}
	async setProjectField(
		_projectId: string,
		itemId: string,
		fieldId: string,
		optionId: string
	) {
		this.boardWrites++;
		const item = [...this.items.values()].find((i) => i.id === itemId);
		if (!item) throw new Error(`no item ${itemId}`);
		const kind = Object.entries(this.board?.fields ?? {}).find(
			([, f]) => f?.id === fieldId
		)?.[0] as BoardField;
		item[kind] = optionId;
	}
}

export const makeTask = (id: string, overrides: Partial<Task> = {}): Task => ({
	id,
	title: `Task ${id}`,
	description: `Description ${id}`,
	status: 'pending',
	priority: 'medium',
	dependencies: [],
	details: '',
	testStrategy: '',
	subtasks: [],
	...overrides
});

const option = (name: string) => ({ id: `O_${name}`, name });

/** A board with the default Status options (Deferred and Cancelled left out) */
export const board = (): ProjectBoard => ({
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
