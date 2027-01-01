/**
 * @fileoverview Types for the one-way GitHub Issues push
 */

import type { Task, TaskStatus } from '../../common/types/index.js';

/**
 * How a tracker names an issue: a number on GitHub and GitLab, a key such as
 * `PROJ-123` on a tracker that has those
 */
export type IssueRef = number | string;

/** Link stored in `task.metadata.github`, keyed by (tag, id) */
export interface GitHubLink {
	repo: string;
	/**
	 * The GitLab or Jira host the issue is on; absent on GitHub. The same path can
	 * exist on both, so a link counts only for the host it was made on
	 */
	host?: string;
	issueNumber: IssueRef;
	/** The issue's `RemoteIssue.id`, on a tracker whose issues change key */
	issueId?: string;
	url: string;
	syncedAt: string;
	/** The task status at the last push or pull; the base a pull compares against */
	lastPushedStatus: TaskStatus;
	/** Hash of the issue content last written to GitHub */
	bodyHash: string;
	/**
	 * The assignee at the last push or pull; the base a sync compares against.
	 * Absent when nobody was assigned, or on links saved by older versions
	 */
	assignee?: string;
	/** The body was pushed with Details and Test strategy; later pushes keep them */
	includeDetails?: boolean;
	/**
	 * The issue was written by hand and imported; push never changes it, and
	 * pull reads only whether it is open or closed
	 */
	imported?: boolean;
	/**
	 * The board option names (Status, Priority) at the last push or pull;
	 * the base push and pull compare the card against (#1228). Absent on
	 * links saved before it, until a push sets or finds the board's values
	 */
	board?: Partial<Record<'status' | 'priority', string>>;
}

export type IssueState = 'open' | 'closed';
export type IssueStateReason = 'completed' | 'not_planned';

/** What a task looks like as a GitHub issue */
export interface RenderedIssue {
	title: string;
	body: string;
	labels: string[];
	state: IssueState;
	stateReason?: IssueStateReason;
}

/** A label as push creates it when the repo doesn't have it yet */
export interface LabelSpec {
	name: string;
	/** Hex colour without the `#` */
	color: string;
	description: string;
}

/** An issue as read back from GitHub */
export interface RemoteIssue {
	number: IssueRef;
	/** Never changes, unlike a key; set only when `number` can change */
	id?: string;
	url: string;
	title: string;
	/** Starts with the marker line push wrote, however the tracker stores it */
	body: string;
	labels: string[];
	/** Logins, lowercase */
	assignees: string[];
	state: IssueState;
	stateReason?: IssueStateReason;
	/** Login of the account that opened the issue */
	author?: string;
	/** GitHub's author_association: OWNER, MEMBER, COLLABORATOR, NONE, ... */
	authorAssociation?: string;
	/** Something the last push had to leave out can be written now */
	incomplete?: boolean;
}

export interface RepoInfo {
	fullName: string;
	url: string;
	/** The branch GitHub opens the repository on, such as `main` */
	defaultBranch?: string;
}

/** A local task together with the tag it lives in */
export interface SyncTask {
	tag: string;
	task: Task;
}

type PlanAction = 'create' | 'update' | 'skip' | 'close';

export interface PlanStep {
	action: PlanAction;
	tag: string;
	taskId: string;
	title: string;
	issueNumber?: IssueRef;
	/** The link was rebuilt from the hidden marker, not from metadata */
	recovered?: boolean;
	/** Status a recovered link's issue holds on GitHub */
	remoteStatus?: TaskStatus;
	/** Issue URL, known when the issue already exists */
	url?: string;
	reason?: string;
	/**
	 * An open pull request that closes the issue when it merges: the task is
	 * done, so push keeps the issue open and in review until then (#1227)
	 */
	pullRequest?: number;
}

/** An open issue that no task in any tag, archived ones included, claims any more */
export interface OrphanIssue {
	issueNumber: IssueRef;
	url: string;
	title: string;
	tag?: string;
	taskId?: string;
}

/**
 * GitHub "blocked by" relationships push adds to or removes from one issue
 * to match its task's dependencies (#1186)
 */
export interface BlockedByStep {
	tag: string;
	taskId: string;
	issueNumber: IssueRef;
	/** Issue numbers to add as blockers */
	add: IssueRef[];
	/** Issue numbers to remove as blockers; only issues linked to a task */
	remove: IssueRef[];
}

export interface PushPlan {
	repo: string;
	steps: PlanStep[];
	orphans: OrphanIssue[];
	/** Left out when GitHub's issue dependencies could not be read */
	blockedBy?: BlockedByStep[];
	/** Problems that did not stop the push, such as issue dependencies being unavailable */
	warnings?: string[];
	/** `github.project` is set: push also brings that board in step (#1191) */
	projectBoard?: boolean;
	/**
	 * What push changes on that board: issues to add, and Status and
	 * Priority values to set (#1218). Left out when no board is configured
	 * or it couldn't be read; a warning then says why
	 */
	project?: { add: number; status: number; priority: number };
}

export interface PushOptions {
	/** `owner/name`; defaults to the repo reported by `gh repo view` */
	repo?: string;
	/** Push only this tag; defaults to the active tag */
	tag?: string;
	/** Push every tag. Cannot be combined with `tag` */
	allTags?: boolean;
	/**
	 * Push only these task ids (top-level tasks), as a list or a comma
	 * separated string; defaults to every task in scope
	 */
	taskIds?: string[] | string;
	/**
	 * Write Details and Test strategy into issue bodies. Left out, each issue
	 * keeps the choice of its last push (#1181)
	 */
	includeDetails?: boolean;
	closeOrphans?: boolean;
	dryRun?: boolean;
	/** Pause between writes in ms (default 400) */
	delayMs?: number;
}

export interface ProjectCounts {
	added: number;
	updated: number;
	/** False when the board couldn't be read or a write failed; a warning says why (#1217) */
	synced: boolean;
}

export interface PushResult {
	dryRun: boolean;
	plan: PushPlan;
	created: number;
	updated: number;
	skipped: number;
	closed: number;
	/** "Blocked by" relationships added and removed on GitHub */
	blockedByAdded: number;
	blockedByRemoved: number;
	/**
	 * Issues added to the `github.project` board and Status/Priority values
	 * set there; only on a real push with a board configured (#1191)
	 */
	project?: ProjectCounts;
	orphans: OrphanIssue[];
	/** The plan's warnings, and things writing the push could not do, such as a missing milestone */
	warnings: string[];
}

/**
 * apply: the issue changed, the task did not; set the task to the issue's status
 * sync: both sides already agree; only record that they are in sync
 * conflict: both changed to different statuses; the task is left alone
 * skip: nothing to do, see `reason`
 */
export type PullAction = 'apply' | 'sync' | 'conflict' | 'skip';

export interface PullStep {
	action: PullAction;
	tag: string;
	taskId: string;
	title: string;
	issueNumber?: IssueRef;
	/** The task's current status */
	from?: TaskStatus;
	/** The status the issue stands for */
	to?: TaskStatus;
	/**
	 * The assignee the pull gives the task, when it changes: a login, or null
	 * to clear it. Applied whatever `action` is
	 */
	assignTo?: string | null;
	/**
	 * GitHub's assignee (null for nobody) when the assignee changed on both
	 * sides; the task keeps its own
	 */
	githubAssignee?: string | null;
	reason?: string;
	/**
	 * The board card's Status option, when the card moved since the last
	 * sync (#1228); pull records it as the board's base
	 */
	card?: string;
	/**
	 * Set when `to` comes from the card: the status the issue still stands
	 * for, which stays the issue's base so push updates its labels
	 */
	issueStatus?: TaskStatus;
}

export interface PullPlan {
	repo: string;
	steps: PullStep[];
	/** Problems that did not stop the pull, such as a board it couldn't read */
	warnings?: string[];
}

export interface PullOptions {
	/** `owner/name`; defaults to the repo reported by `gh repo view` */
	repo?: string;
	/** Pull only this tag; defaults to the active tag */
	tag?: string;
	/** Pull every tag. Cannot be combined with `tag` */
	allTags?: boolean;
	/** Pull only these task ids (top-level tasks), as a list or comma separated */
	taskIds?: string[] | string;
	dryRun?: boolean;
}

export interface PullResult {
	dryRun: boolean;
	plan: PullPlan;
	applied: number;
	synced: number;
	conflicts: number;
	skipped: number;
	/** Tasks whose assignee the pull changed */
	assigned: number;
}

export interface ImportOptions {
	/** `owner/name`; defaults to the repo reported by `gh repo view` */
	repo?: string;
	/** Tag the new tasks go in; defaults to the active tag */
	tag?: string;
	/** Import only open issues carrying this label */
	label?: string;
	dryRun?: boolean;
}

/**
 * create: a new task for the issue
 * link: an unlinked task titled `<title> (#<n>)` already stands for the issue
 */
export interface ImportStep {
	action: 'create' | 'link';
	issueNumber: IssueRef;
	/** The issue's title */
	title: string;
	url: string;
	/** The task's id; unknown for a create in a dry run */
	taskId?: string;
}

export interface ImportResult {
	dryRun: boolean;
	repo: string;
	tag: string;
	steps: ImportStep[];
	created: number;
	linked: number;
	/** Open issues already linked to a task, or written by push */
	skipped: number;
}

export interface GitHubStatus {
	/** Where issues live, from config.json or the `origin` remote */
	tracker: string;
	/** That tracker's CLI; Jira needs none */
	cli?: string;
	/** Whether `cli` is on PATH, signed in or not */
	cliInstalled?: boolean;
	/** What to do when `ghAvailable` is false */
	signInHint: string;
	/** Its CLI is installed and signed in; for Jira, its account works */
	ghAvailable: boolean;
	repo: string | null;
	/** Why `repo` can't be opened. Only Jira's is checked: config.json names it */
	repoProblem?: { message: string; fix?: string };
	linkedTasks: number;
	unlinkedTasks: number;
	/** `github.progress`: where task status lives (#1228) */
	progress: 'file' | 'github';
	/** Status changes not on GitHub yet (the outbox); 0 in mode 'file' */
	queued: number;
}

export interface UnlinkResult {
	tag: string;
	taskId: string;
	issueNumber: IssueRef;
	url: string;
}
