/**
 * @fileoverview The in-memory GitHub client push.test.ts runs against: it
 * counts writes and can fail them on cue
 */

import {
	ERROR_CODES,
	TaskGraphError
} from '../../../src/common/errors/taskgraph-error.js';
import type {
	CreateIssueInput,
	IssueClient,
	UpdateIssueInput
} from '../../../src/modules/github/adapters/issue-tracker.interface.js';
import type {
	RemoteIssue,
	RepoInfo
} from '../../../src/modules/github/types.js';

export const REPO = 'acme/app';
const VIEWER = 'octocat';

/** What the `gh` client answers for a deleted issue */
const goneIssue = (number: number) =>
	new TaskGraphError(
		`Issue #${number} was deleted in GitHub, or your account can't see it (410)`,
		ERROR_CODES.NOT_FOUND
	);

export class InMemoryGitHub implements IssueClient {
	issues: RemoteIssue[] = [];
	writes = 0;
	/** Throw on the Nth createIssue call (1-based) */
	failCreateOn?: number;
	/** Throw on every updateIssue call, as a rate limit would */
	failUpdates = false;
	/** Runs while an issue is being created, as another session would */
	duringCreate?: () => Promise<unknown>;
	milestones = [{ number: 4, title: 'Tidemark v1' }];
	milestoneLists = 0;
	issueTypes: string[] | Error = ['Task', 'Bug', 'Feature'];
	issueTypeLists = 0;
	private creates = 0;

	async getRepo(): Promise<RepoInfo> {
		return { fullName: REPO, url: `https://github.com/${REPO}` };
	}
	async getViewer(): Promise<string> {
		return VIEWER;
	}
	async listIssues(label: string): Promise<RemoteIssue[]> {
		return this.issues
			.filter((i) => i.labels.includes(label))
			.map((i) => ({ ...i }));
	}
	async getIssue(number: number) {
		const issue = this.issues.find((i) => i.number === number);
		if (!issue) throw goneIssue(number);
		return { ...issue };
	}
	async createIssue(input: CreateIssueInput): Promise<RemoteIssue> {
		this.creates++;
		if (this.creates === this.failCreateOn) throw new Error('network down');
		await this.duringCreate?.();
		this.writes++;
		const number = this.issues.length + 1;
		const issue: RemoteIssue = {
			number,
			url: `https://github.com/${REPO}/issues/${number}`,
			state: 'open',
			author: VIEWER,
			assignees: [],
			...input
		};
		this.issues.push(issue);
		return { ...issue };
	}
	async updateIssue(
		number: number,
		input: UpdateIssueInput
	): Promise<RemoteIssue> {
		if (this.failUpdates) throw new Error('secondary rate limit');
		this.writes++;
		const issue = this.issues.find((i) => i.number === number);
		if (!issue) throw goneIssue(number);
		Object.assign(issue, input);
		return { ...issue };
	}
	async changeAssignees(): Promise<RemoteIssue> {
		throw new Error('these tests assign nobody');
	}
	async listMilestones() {
		this.milestoneLists++;
		return this.milestones;
	}
	async listIssueTypes() {
		this.issueTypeLists++;
		if (this.issueTypes instanceof Error) throw this.issueTypes;
		return this.issueTypes;
	}
	async ensureLabels(): Promise<void> {
		this.writes++;
	}
	// Issue dependencies are covered in blocked-by.test.ts
	async getBlockedBy() {
		return new Map();
	}
	async getClosingPullRequests() {
		return new Map<number, number[]>();
	}
	async changeBlockedBy(): Promise<void> {}
	// Project boards are covered in project-board.test.ts
	async getProject(): Promise<null> {
		return null;
	}
	async getProjectItems() {
		return new Map();
	}
	async addToProject(): Promise<string> {
		throw new Error('no project board here');
	}
	async setProjectField(): Promise<void> {}
}
