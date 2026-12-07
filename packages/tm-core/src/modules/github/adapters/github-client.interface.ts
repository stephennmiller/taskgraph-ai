/**
 * @fileoverview The GitHub operations the push needs. Implemented by the
 * `gh` CLI client; tests use an in-memory one.
 */

import type {
	IssueState,
	LabelSpec,
	IssueStateReason,
	RemoteIssue,
	RepoInfo
} from '../types.js';

export interface CreateIssueInput {
	title: string;
	body: string;
	labels: string[];
	/** Logins to assign to the new issue */
	assignees?: string[];
	/** Milestone number to put the new issue in */
	milestone?: number;
}

export interface UpdateIssueInput
	extends Partial<Omit<CreateIssueInput, 'assignees' | 'milestone'>> {
	state?: IssueState;
	stateReason?: IssueStateReason;
}

/** An issue's GraphQL node id, and the node ids of the issues blocking it */
export interface IssueRelations {
	id: string;
	blockedBy: string[];
}

export interface GitHubClient {
	getRepo(): Promise<RepoInfo>;
	/** Login of the account the client acts as */
	getViewer(): Promise<string>;
	/** Issues carrying the label (any label when omitted), open and closed by default */
	listIssues(label?: string, state?: 'open' | 'all'): Promise<RemoteIssue[]>;
	createIssue(input: CreateIssueInput): Promise<RemoteIssue>;
	updateIssue(number: number, input: UpdateIssueInput): Promise<RemoteIssue>;
	/** Add or remove these assignees, leaving the issue's others alone */
	changeAssignees(
		number: number,
		change: 'add' | 'remove',
		logins: string[]
	): Promise<RemoteIssue>;
	/** Every milestone in the repository, open and closed */
	listMilestones(): Promise<Array<{ number: number; title: string }>>;
	/** Create any of the labels that do not exist yet; an existing one keeps its colour */
	ensureLabels(labels: LabelSpec[]): Promise<void>;
	/**
	 * Each issue's node id and "blocked by" issues, by issue number; an issue
	 * that doesn't exist is left out. Throws where GitHub has no issue
	 * dependencies
	 */
	getBlockedBy(numbers: number[]): Promise<Map<number, IssueRelations>>;
	/** Add or remove one "blocked by" relationship, by node ids */
	changeBlockedBy(
		change: 'add' | 'remove',
		issueId: string,
		blockingIssueId: string
	): Promise<void>;
}
