/**
 * @fileoverview In-memory GitHub client and task builder shared by the
 * GitHub sync integration tests.
 */

import type { Task } from '../../../src/common/types/index.js';
import type {
	CreateIssueInput,
	GitHubClient,
	UpdateIssueInput
} from '../../../src/modules/github/adapters/github-client.interface.js';
import type { RemoteIssue } from '../../../src/modules/github/types.js';

export const REPO = 'acme/app';

export class FakeGitHub implements GitHubClient {
	issues: RemoteIssue[] = [];
	/** "Blocked by" relationships by node id (`I<number>`, or any id for another repo's issue) */
	blockedBy = new Map<string, Set<string>>();
	/** Answer getBlockedBy as a GitHub without issue dependencies does */
	noDependencies = false;
	relationWrites = 0;
	async getRepo() {
		return { fullName: REPO, url: `https://github.com/${REPO}` };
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
	async createIssue(input: CreateIssueInput) {
		const number = this.issues.length + 1;
		const issue: RemoteIssue = {
			number,
			url: `https://github.com/${REPO}/issues/${number}`,
			state: 'open',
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
	async ensureLabels() {}
	async getBlockedBy(numbers: number[]) {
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
