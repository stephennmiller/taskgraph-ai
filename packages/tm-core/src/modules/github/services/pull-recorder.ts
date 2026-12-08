/**
 * @fileoverview Writes what a pull found to the local tasks: the status or
 * assignee GitHub won, and the link's new base for the next sync
 */

import type { Task } from '../../../common/types/index.js';
import type { TasksDomain } from '../../tasks/tasks-domain.js';
import type { GitHubLink, PullStep, SyncTask } from '../types.js';
import { getLink } from './sync-planner.js';

type TaskWriter = Pick<TasksDomain, 'updateStatus' | 'modifyTask'>;

/** Set the task's status if GitHub won, and move the link's base to it */
export async function recordPull(
	tasks: TaskWriter,
	repo: string,
	step: PullStep,
	{ task }: SyncTask,
	syncedAt: string
): Promise<void> {
	const { to, card, issueStatus } = step;
	if (!getLink(task, repo) || !to) return;
	if (step.action === 'apply') {
		// GitHub's state wins a pull, criteria or not
		await tasks.updateStatus(step.taskId, to, step.tag, { force: true });
	}
	// Merge into the link as stored now, so a push that finished meanwhile keeps its fields
	await tasks.modifyTask(
		task.id,
		(current) => {
			const latest = getLink(current as Task, repo);
			if (!latest) return {};
			// A moved card is the board's new base. When the task took the
			// card's status, the issue's base stays, so push relabels it (#1228)
			const github: GitHubLink = {
				...latest,
				lastPushedStatus: issueStatus ?? to,
				syncedAt,
				...(card && { board: { ...latest.board, status: card } })
			};
			return { metadata: { ...current.metadata, github } };
		},
		step.tag
	);
}

/** Give the task the issue's assignee, and move the link's base to it */
export async function recordAssignee(
	tasks: TaskWriter,
	repo: string,
	login: string | null,
	{ tag, task }: SyncTask
): Promise<void> {
	const assignee = login ?? undefined;
	await tasks.modifyTask(
		task.id,
		(current) => {
			const latest = getLink(current as Task, repo);
			// Assigned again since the pull read it: that change wins
			if (!latest || current.assignee !== task.assignee) return {};
			const github: GitHubLink = { ...latest, assignee };
			return { assignee, metadata: { ...current.metadata, github } };
		},
		tag
	);
}
