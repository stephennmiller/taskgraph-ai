/**
 * @fileoverview An in-memory tracker unlike GitHub: issues have keys
 * (`PROJ-1`) that change with their project's, a stable ID, and no room for a
 * hidden line in the body. It has no milestones, issue types, boards, issue
 * dependencies or closing pull requests.
 */

import {
	ERROR_CODES,
	TaskGraphError
} from '../../../src/common/errors/taskgraph-error.js';
import type {
	CreateIssueInput,
	IssueClient,
	IssueTracker,
	UpdateIssueInput
} from '../../../src/modules/github/adapters/issue-tracker.interface.js';
import { parseMarker } from '../../../src/modules/github/services/issue-renderer.js';
import type {
	IssueRef,
	RemoteIssue
} from '../../../src/modules/github/types.js';

const lacks = (feature: string) => async (): Promise<never> => {
	throw new TaskGraphError(
		`Keyed has no ${feature}`,
		ERROR_CODES.NOT_IMPLEMENTED
	);
};

type Stored = RemoteIssue & { id: string };

export class KeyedClient implements IssueClient {
	project = 'PROJ';
	/** Bodies as people see them: without the marker line */
	issues: Stored[] = [];
	/** The marker line of each issue push wrote, by stable ID */
	markers = new Map<string, string>();
	writes = 0;

	private read({ ...issue }: Stored): RemoteIssue {
		const marker = this.markers.get(issue.id);
		return marker ? { ...issue, body: `${marker}\n\n${issue.body}` } : issue;
	}

	private write(issue: Stored, input: UpdateIssueInput): RemoteIssue {
		this.writes++;
		Object.assign(issue, input);
		if (input.body !== undefined && parseMarker(input.body)) {
			const [marker, , ...rest] = input.body.split('\n');
			this.markers.set(issue.id, marker);
			issue.body = rest.join('\n');
		}
		return this.read(issue);
	}

	private find(key: IssueRef): Stored {
		const issue = this.issues.find((i) => i.number === key);
		if (!issue) throw new Error(`Keyed request failed (404): no ${key}`);
		return issue;
	}

	/** The project's key changes, and every issue's with it */
	renameProject(key: string): void {
		this.project = key;
		for (const issue of this.issues) {
			issue.number = String(issue.number).replace(/^[^-]+/, key);
			issue.url = `https://keyed.test/browse/${issue.number}`;
		}
	}

	async getRepo() {
		return { fullName: this.project, url: 'https://keyed.test' };
	}
	async getViewer() {
		return 'jane';
	}
	async listIssues(label?: string, state: 'open' | 'all' = 'all') {
		return this.issues
			.filter((i) => !label || i.labels.includes(label))
			.filter((i) => state === 'all' || i.state === 'open')
			.map((i) => this.read(i));
	}
	async getIssue(key: IssueRef) {
		return this.read(this.find(key));
	}
	async createIssue(input: CreateIssueInput) {
		const n = this.issues.length + 1;
		const issue: Stored = {
			id: String(10000 + n),
			number: `${this.project}-${n}`,
			url: `https://keyed.test/browse/${this.project}-${n}`,
			state: 'open',
			author: 'jane',
			title: '',
			body: '',
			labels: [],
			assignees: []
		};
		this.issues.push(issue);
		return this.write(issue, input);
	}
	async updateIssue(key: IssueRef, input: UpdateIssueInput) {
		return this.write(this.find(key), input);
	}
	async ensureLabels() {}
	changeAssignees = lacks('assignees');
	listMilestones = lacks('milestones');
	listIssueTypes = lacks('issue types');
	getBlockedBy = lacks('issue dependencies');
	getClosingPullRequests = lacks('closing pull requests');
	changeBlockedBy = lacks('issue dependencies');
	getProject = lacks('boards');
	getProjectItems = lacks('boards');
	addToProject = lacks('boards');
	setProjectField = lacks('boards');
}

export const keyedTracker = (client: KeyedClient): IssueTracker => ({
	name: 'Keyed',
	cli: 'keyed',
	signInHint: 'Install the Keyed CLI, then run `keyed auth login`',
	linkHost: 'keyed.test',
	cliAvailable: async () => true,
	viewer: async () => 'jane',
	detectRepo: async () => client.project,
	client: () => client
});
