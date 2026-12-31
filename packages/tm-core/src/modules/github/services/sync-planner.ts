/**
 * @fileoverview Pure planner: local tasks + links + GitHub state -> steps
 */

import {
	ERROR_CODES,
	TaskGraphError
} from '../../../common/errors/taskgraph-error.js';
import type { Task } from '../../../common/types/index.js';
import { assigneeOf } from '../../tasks/utils/assignee.js';
import { parseTaskIds } from '../../tasks/validation/task-id.js';
import type {
	GitHubLink,
	IssueRef,
	OrphanIssue,
	PlanStep,
	PushPlan,
	RemoteIssue,
	SyncTask
} from '../types.js';
import {
	hashIssue,
	issueRef,
	parseMarker,
	renderIssue
} from './issue-renderer.js';
import { sameStatus, statusFromIssue, statusToPush } from './issue-status.js';

export interface PlanInput {
	repo: string;
	tasks: SyncTask[];
	/** Issues carrying the prefix's bare label, open and closed */
	remote: RemoteIssue[];
	includeDetails?: boolean;
	closeOrphans?: boolean;
	/** Tags being pushed; orphans from other tags are left alone */
	scopeTags?: string[];
	/**
	 * Issues linked to a task outside `tasks` (another tag's, or archived):
	 * neither orphans nor free to relink, whatever their marker says (#1285)
	 */
	linkedElsewhere?: ReadonlySet<IssueRef>;
	/** Login push runs as; a lost link is recovered only from its issues */
	viewer?: string;
	/** `github.labelPrefix`; defaults to `taskgraph` */
	labelPrefix?: string;
	/** An open pull request that closes the issue, by issue number (#1227) */
	closing?: ReadonlyMap<IssueRef, number>;
}

const keyOf = (tag: string, id: string) => `${tag}\u0000${id}`;

/** GitHub owner and repository names ignore case */
export const sameRepo = (a: string, b: string) =>
	a.toLowerCase() === b.toLowerCase();

/** A key as trackers write them, such as `PROJ-123` */
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/;

/**
 * Whether a link's issue is a number or a key. tasks.json is shared, and the
 * value ends up in request paths: anything else is no link
 */
const isIssueRef = (value: unknown): value is IssueRef =>
	typeof value === 'number'
		? Number.isSafeInteger(value) && value > 0
		: typeof value === 'string' && ISSUE_KEY.test(value);

/** The stored link to any repo, if it is one */
export const storedLink = (task: Task) => {
	const link = task.metadata?.github as GitHubLink | undefined;
	return isIssueRef(link?.issueNumber) && typeof link?.repo === 'string'
		? link
		: undefined;
};

/**
 * The tasks as a sync with `host` sees them (undefined is GitHub): a link
 * made on another host is left out, so its issue number is never taken for
 * one here. The stored task keeps it until push links the task here
 */
export function onlyLinksOf(
	host: string | undefined,
	tasks: SyncTask[]
): SyncTask[] {
	return tasks.map((synced) => {
		const { github, ...metadata } = synced.task.metadata ?? {};
		const link = github as GitHubLink | undefined;
		return !link || link.host === host
			? synced
			: { ...synced, task: { ...synced.task, metadata } };
	});
}

/** The stored link, if it points at the repo being pushed to */
export function getLink(task: Task, repo: string): GitHubLink | undefined {
	const link = storedLink(task);
	return link && sameRepo(link.repo, repo) ? link : undefined;
}

/** Longer than any tracker's listing lags behind a write */
const LISTING_LAG_MS = 10 * 60_000;

/** Stable IDs of the issues a push or pull synced in the last ten minutes */
export function writtenLately(tasks: SyncTask[], now: Date): string[] {
	const ids = tasks.flatMap(({ task }) => {
		const link = storedLink(task);
		const age = now.getTime() - Date.parse(link?.syncedAt ?? '');
		return link?.issueId && age < LISTING_LAG_MS ? [link.issueId] : [];
	});
	return [...new Set(ids)];
}

/**
 * Issues push would close as done now, so it asks GitHub which open pull
 * request closes them (#1227): the task became done since the last sync,
 * and its issue is open
 */
export function closableIssues(
	tasks: SyncTask[],
	repo: string,
	remote: RemoteIssue[]
): IssueRef[] {
	const open = new Set(
		remote.filter((i) => i.state === 'open').map((i) => i.number)
	);
	return tasks.flatMap(({ task }) => {
		const link = getLink(task, repo);
		return link &&
			!link.imported &&
			task.status === 'done' &&
			!sameStatus('done', link.lastPushedStatus) &&
			open.has(link.issueNumber)
			? [link.issueNumber]
			: [];
	});
}

export function planSync(input: PlanInput): PushPlan {
	const { repo, tasks, remote } = input;
	const byNumber = new Map(remote.map((issue) => [issue.number, issue]));

	// Every issue a task links to. A moved task's issue keeps its old marker
	// until its next push, so the marker alone doesn't say whose it is
	const claimed = new Set(input.linkedElsewhere);
	for (const { task } of tasks) {
		const link = getLink(task, repo);
		if (link) claimed.add(link.issueNumber);
	}

	const byMarker = new Map<string, RemoteIssue>();
	for (const issue of remote) {
		if (!input.viewer || issue.author !== input.viewer) continue;
		if (claimed.has(issue.number)) continue;
		const marker = parseMarker(issue.body);
		if (marker) byMarker.set(keyOf(marker.tag, marker.id), issue);
	}

	// Pass 1: decide where each task's issue is (metadata, marker, or none)
	const numbers = new Map<string, Map<string, IssueRef>>();
	const found = tasks.map(({ tag, task }) => {
		const id = String(task.id);
		const link = getLink(task, repo);
		const recovered = link ? undefined : byMarker.get(keyOf(tag, id));
		const number = link?.issueNumber ?? recovered?.number;
		if (number !== undefined) {
			claimed.add(number);
			if (!numbers.has(tag)) numbers.set(tag, new Map());
			numbers.get(tag)?.set(id, number);
		}
		return { tag, task, link, recovered, number };
	});

	const creating = new Set(
		found
			.filter((f) => f.number === undefined)
			.map((f) => keyOf(f.tag, String(f.task.id)))
	);

	// Pass 2: one step per task
	const steps: PlanStep[] = found.map(
		({ tag, task, link, recovered, number }) => {
			const base = { tag, taskId: String(task.id), title: task.title };
			if (number === undefined) return { ...base, action: 'create' };
			if (!link) {
				return {
					...base,
					action: 'update',
					issueNumber: number,
					recovered: true,
					url: recovered?.url,
					remoteStatus:
						recovered &&
						statusFromIssue(recovered, undefined, input.labelPrefix),
					reason: 'link recovered from issue marker'
				};
			}
			if (link.imported) {
				return {
					...base,
					action: 'skip',
					issueNumber: number,
					reason: 'imported issue, push leaves it alone'
				};
			}
			const pullRequest = input.closing?.get(number);
			const { status } = statusToPush(
				task,
				link,
				byNumber.get(number),
				pullRequest,
				input.labelPrefix
			);
			const held: Partial<PlanStep> =
				pullRequest === undefined
					? {}
					: {
							pullRequest,
							reason: `${issueRef(number)} stays open until pull request #${pullRequest} merges`
						};
			const hashWith = (s: Task['status']) =>
				hashIssue(
					renderIssue(
						{ ...task, status: s },
						{
							tag,
							labelPrefix: input.labelPrefix,
							includeDetails: input.includeDetails ?? link.includeDetails,
							issueNumbers: numbers.get(tag)
						}
					)
				);
			// As last pushed, before GitHub's status was taken in: unchanged too
			if (![status, task.status].some((s) => hashWith(s) === link.bodyHash)) {
				return {
					...base,
					action: 'update',
					issueNumber: number,
					reason: 'content changed',
					...held
				};
			}
			if (byNumber.get(number)?.incomplete) {
				return {
					...base,
					action: 'update',
					issueNumber: number,
					reason: 'priority not set yet',
					...held
				};
			}
			if (assigneeOf(task) !== link.assignee) {
				return {
					...base,
					action: 'update',
					issueNumber: number,
					reason: 'assignee changed',
					...held
				};
			}
			if (
				input.includeDetails !== undefined &&
				input.includeDetails !== Boolean(link.includeDetails)
			) {
				return {
					...base,
					action: 'update',
					issueNumber: number,
					reason: 'details choice saved',
					...held
				};
			}
			const waitsOnNew = (task.dependencies ?? []).some((dep) =>
				creating.has(keyOf(tag, String(dep)))
			);
			if (waitsOnNew) {
				return {
					...base,
					action: 'update',
					issueNumber: number,
					reason: 'dependency issue not created yet',
					...held
				};
			}
			return { ...base, action: 'skip', issueNumber: number, ...held };
		}
	);

	// Orphans: open issues with a marker that no task in any tag claims
	const scope = input.scopeTags ? new Set(input.scopeTags) : undefined;
	const orphans: OrphanIssue[] = [];
	for (const issue of remote) {
		if (issue.state !== 'open' || claimed.has(issue.number)) continue;
		const marker = parseMarker(issue.body);
		if (!marker || (scope && !scope.has(marker.tag))) continue;
		orphans.push({
			issueNumber: issue.number,
			url: issue.url,
			title: issue.title,
			tag: marker.tag,
			taskId: marker.id
		});
	}

	if (input.closeOrphans) {
		for (const orphan of orphans) {
			steps.push({
				action: 'close',
				tag: orphan.tag ?? '',
				taskId: orphan.taskId ?? '',
				title: orphan.title,
				issueNumber: orphan.issueNumber,
				reason: 'task no longer exists locally'
			});
		}
	}

	return { repo, steps, orphans };
}

/**
 * A plan shown before a prompt is stale once another push linked a task it
 * would create: running it would open a second issue (#1218)
 */
export function assertStillNew(plan: PushPlan, now: SyncTask[]): void {
	const key = (tag: string, id: string) => `${tag}\u0000${id}`;
	const creates = new Set(
		plan.steps
			.filter((s) => s.action === 'create')
			.map((s) => key(s.tag, s.taskId))
	);
	const linked = now.some(
		(t) => creates.has(key(t.tag, String(t.task.id))) && storedLink(t.task)
	);
	if (linked) {
		throw new TaskGraphError(
			'The tasks changed since the plan: another push linked a task this one would create. Nothing was written; run push again',
			ERROR_CODES.VALIDATION_ERROR
		);
	}
}

/**
 * The top-level task IDs push or pull was given (`--id`), or undefined for
 * all. Throws TASK_NOT_FOUND naming each ID no task in `tasks` has
 */
export function wantedTaskIds(
	taskIds: string[] | string | undefined,
	tasks: SyncTask[]
): string[] | undefined {
	if (taskIds === undefined) return undefined;
	const wanted = Array.isArray(taskIds)
		? taskIds.map(String)
		: parseTaskIds(taskIds);
	const known = new Set(tasks.map((t) => String(t.task.id)));
	const missing = wanted.filter((id) => !known.has(id));
	if (missing.length > 0) {
		throw new TaskGraphError(
			`Task ${missing.join(', ')} not found`,
			ERROR_CODES.TASK_NOT_FOUND
		);
	}
	return wanted;
}
