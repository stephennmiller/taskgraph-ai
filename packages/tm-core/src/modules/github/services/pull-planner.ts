/**
 * @fileoverview Pure planner: local tasks + links + GitHub state -> pull steps
 *
 * Each linked task is compared three ways. The base is the status at the last
 * sync (`link.lastPushedStatus`); a side has "changed" when it differs from it.
 */

import type { Task } from '../../../common/types/index.js';
import type {
	GitHubLink,
	PullPlan,
	PullStep,
	RemoteIssue,
	SyncTask
} from '../types.js';
import { assigneeOf } from '../../tasks/utils/assignee.js';
import { sameStatus, statusFromIssue } from './issue-status.js';
import type { Card } from './project-board.js';
import { getLink } from './sync-planner.js';

export interface PullPlanInput {
	repo: string;
	tasks: SyncTask[];
	/** Issues carrying the prefix's bare label, open and closed, plus imported ones */
	remote: RemoteIssue[];
	/** `github.labelPrefix`; defaults to `taskgraph` */
	labelPrefix?: string;
	/** Each linked issue's card on the `github.project` board (#1228) */
	cards?: ReadonlyMap<number, Card>;
}

export function planPull(input: PullPlanInput): PullPlan {
	const byNumber = new Map(input.remote.map((issue) => [issue.number, issue]));

	const steps = input.tasks.map(({ tag, task }): PullStep => {
		const base = { tag, taskId: String(task.id), title: task.title };
		const link = getLink(task, input.repo);
		if (!link) {
			return {
				...base,
				action: 'skip',
				reason: 'not linked, push first'
			};
		}
		const issue = byNumber.get(link.issueNumber);
		if (!issue) {
			return {
				...base,
				action: 'skip',
				issueNumber: link.issueNumber,
				reason: 'issue not found on GitHub'
			};
		}

		const assignee = assigneeChange(task, link, issue);
		const from = task.status;
		// An imported issue says only open (pending) or closed. Push never
		// writes to it, so a local change can't conflict with it
		const issueTo =
			link.imported && issue.state === 'open'
				? 'pending'
				: statusFromIssue(issue, link.lastPushedStatus, input.labelPrefix);
		// A card moved since the last sync sets `to` when the issue didn't
		// change; the issue's change wins (#1228)
		const card = link.imported ? undefined : input.cards?.get(link.issueNumber);
		const moved =
			card?.status !== undefined &&
			link.board?.status !== undefined &&
			card.name.toLowerCase() !== link.board.status.toLowerCase();
		const fromCard =
			moved && sameStatus(issueTo, link.lastPushedStatus)
				? card.status
				: undefined;
		const to = fromCard ?? issueTo;
		const step = {
			...base,
			issueNumber: link.issueNumber,
			from,
			to,
			...(moved && { card: card.name }),
			...(fromCard && { issueStatus: issueTo }),
			...assignee
		};
		const localChanged =
			!link.imported && !sameStatus(from, link.lastPushedStatus);
		const remoteChanged = !sameStatus(to, link.lastPushedStatus);

		if (!remoteChanged) {
			return {
				...step,
				action: 'skip',
				reason: localChanged
					? 'changed locally, push to update GitHub'
					: 'unchanged'
			};
		}
		if (sameStatus(from, to)) {
			return { ...step, action: 'sync', reason: 'already in sync' };
		}
		if (!localChanged) return { ...step, action: 'apply' };
		return {
			...step,
			action: 'conflict',
			reason: 'changed on both sides, the local status is kept'
		};
	});

	return { repo: input.repo, steps };
}

/** The issue's assignee as the task would hold it: the task's own if it is among them */
function issueAssignee(task: Task, issue: RemoteIssue): string | undefined {
	const local = assigneeOf(task);
	return local && issue.assignees.includes(local) ? local : issue.assignees[0];
}

/**
 * What a pull does with the assignee: `assignTo` when it changed on GitHub
 * since the last sync and not locally, `githubAssignee` when it changed on
 * both sides to different logins (the task keeps its own), else nothing
 */
function assigneeChange(
	task: Task,
	link: GitHubLink,
	issue: RemoteIssue
): Pick<PullStep, 'assignTo' | 'githubAssignee'> {
	const local = assigneeOf(task);
	const remote = issueAssignee(task, issue);
	if (remote === link.assignee || remote === local) return {};
	return local === link.assignee
		? { assignTo: remote ?? null }
		: { githubAssignee: remote ?? null };
}
