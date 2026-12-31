/**
 * @fileoverview Where tasks sync to: an issue tracker (GitHub, GitLab or
 * Jira), and the issue operations push, pull and import need. They are done
 * by the `gh` or `glab` CLI client, or over Jira's API; tests use an
 * in-memory one.
 */

import type {
	IssueRef,
	IssueState,
	IssueStateReason,
	LabelSpec,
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
	/** Issue type name to give the new issue */
	type?: string;
}

export interface UpdateIssueInput
	extends Partial<Omit<CreateIssueInput, 'assignees' | 'milestone' | 'type'>> {
	state?: IssueState;
	stateReason?: IssueStateReason;
}

/** An issue's stable id (GitHub's GraphQL node id), and those of the issues blocking it */
export interface IssueRelations {
	id: string;
	blockedBy: string[];
	/**
	 * The blockers push added, from a tracker that keeps them. Only these
	 * are removed, and one that someone took off isn't added again
	 */
	pushed?: string[];
}

/** The two single-select fields push sets on a project board (#1191) */
export type BoardField = 'status' | 'priority';

/** A Projects (v2) board: its node id and, per field found, its options */
export interface ProjectBoard {
	id: string;
	fields: Partial<
		Record<BoardField, { id: string; options: { id: string; name: string }[] }>
	>;
}

/** An issue's node id, and its item on the board with each field's option id */
export interface ProjectIssue {
	id: string;
	item?: { id: string } & Partial<Record<BoardField, string>>;
}

/** The issue tracker a project syncs with, and how to reach it */
export interface IssueTracker {
	/** Name shown to people, such as `GitHub` */
	readonly name: string;
	/** Its CLI, which the repo hint names: `gh` or `glab`; Jira needs none */
	readonly cli?: string;
	/** How to sign in, as a full sentence */
	readonly signInHint: string;
	/** Saved in each link as `host`; GitHub links have none */
	readonly linkHost?: string;
	/** Can the tracker be used: its CLI installed, and signed in */
	cliAvailable(): Promise<boolean>;
	/** The signed-in account's login (its name on Jira), lowercase; null when signed out */
	viewer(): Promise<string | null>;
	/** `owner/name` of the project's repository, from the checkout; null when none */
	detectRepo(): Promise<string | null>;
	client(repo: string): IssueClient;
}

/**
 * What push, pull and import do to a tracker's issues. A method for
 * something the tracker doesn't have (boards, milestones, closing pull
 * requests, ...) throws NOT_IMPLEMENTED, and the sync goes on without it.
 *
 * An issue body's first line is the hidden marker naming its task (see
 * `markerFor`). A tracker that can't hide a line in the body takes it off,
 * keeps it elsewhere, and puts it back in every `RemoteIssue.body`.
 */
export interface IssueClient {
	/** What writes left out because the project lacks it, one line each */
	readonly notes?: ReadonlySet<string>;
	getRepo(): Promise<RepoInfo>;
	/** Login of the account the client acts as */
	getViewer(): Promise<string>;
	/**
	 * Issues carrying the label (any label when omitted), open and closed by default
	 * @param written `RemoteIssue.id`s a sync wrote lately, for a tracker
	 * whose listing can still show them as they were
	 */
	listIssues(
		label?: string,
		state?: 'open' | 'all',
		written?: string[]
	): Promise<RemoteIssue[]>;
	/** One issue, open or closed */
	getIssue(number: IssueRef): Promise<RemoteIssue>;
	/** The new issue as the tracker has it: its status can differ from the labels' */
	createIssue(input: CreateIssueInput): Promise<RemoteIssue>;
	/**
	 * Throws TASK_STATUS_ERROR, having written nothing, when the tracker's
	 * workflow doesn't allow the status; push goes on with the other issues
	 */
	updateIssue(number: IssueRef, input: UpdateIssueInput): Promise<RemoteIssue>;
	/**
	 * Which of the names it can't assign, and why; push leaves those issues'
	 * assignees alone. Left out by a tracker that takes logins as they are
	 */
	unassignable?(names: string[]): Promise<Map<string, string>>;
	/**
	 * Move the issue's one assignee from `base`, the last synced, to `name`,
	 * instead of changeAssignees, on a tracker whose issues have only one
	 * @returns The new base: `name`, or `base` when someone else holds the issue
	 */
	reassign?(
		number: IssueRef,
		base: string | undefined,
		name: string | undefined
	): Promise<string | undefined>;
	/** Add or remove these assignees, leaving the issue's others alone */
	changeAssignees(
		number: IssueRef,
		change: 'add' | 'remove',
		logins: string[]
	): Promise<RemoteIssue>;
	/** Every milestone in the repository, open and closed */
	listMilestones(): Promise<Array<{ number: number; title: string }>>;
	/** Names of the issue types the repository offers */
	listIssueTypes(): Promise<string[]>;
	/** Create any of the labels that do not exist yet; an existing one keeps its colour */
	ensureLabels(labels: LabelSpec[]): Promise<void>;
	/**
	 * Each issue's node id and "blocked by" issues, by issue number; an issue
	 * that doesn't exist is left out. Throws where GitHub has no issue
	 * dependencies
	 */
	getBlockedBy(numbers: IssueRef[]): Promise<Map<IssueRef, IssueRelations>>;
	/**
	 * The open pull requests that close each issue when they merge (a
	 * closing keyword or a manual link), by issue number; issues with none
	 * are left out (#1227)
	 */
	getClosingPullRequests(numbers: IssueRef[]): Promise<Map<IssueRef, number[]>>;
	/** Add or remove one "blocked by" relationship, by node ids */
	changeBlockedBy(
		change: 'add' | 'remove',
		issueId: string,
		blockingIssueId: string
	): Promise<void>;
	/**
	 * The board `number` of user or organization `owner`, with the
	 * single-select fields of these names; null when it can't be found
	 */
	getProject(
		owner: string,
		number: number,
		fieldNames: Record<BoardField, string>
	): Promise<ProjectBoard | null>;
	/** Each issue's node id and item on board `projectId`; missing issues left out */
	getProjectItems(
		numbers: IssueRef[],
		projectId: string,
		fieldNames: Record<BoardField, string>
	): Promise<Map<IssueRef, ProjectIssue>>;
	/** Add an issue to a board; returns the new item's id */
	addToProject(projectId: string, contentId: string): Promise<string>;
	/** Set a single-select field on a board item */
	setProjectField(
		projectId: string,
		itemId: string,
		fieldId: string,
		optionId: string
	): Promise<void>;
}
