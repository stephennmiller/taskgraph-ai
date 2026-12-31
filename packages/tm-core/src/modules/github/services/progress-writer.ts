/**
 * @fileoverview The targeted writes `github.progress: "github"` makes for a
 * status or assignee change (#1228): the issue's status label and state, its
 * assignee and the board card's fields, read and written per issue, with no
 * listing of every issue. Then the link's bases move, as a push moves them
 */

import type { Task } from '../../../common/types/index.js';
import type { SentProgress } from '../../storage/adapters/file-storage/progress-cache.js';
import type { TasksDomain } from '../../tasks/tasks-domain.js';
import { assigneeOf } from '../../tasks/utils/assignee.js';
import type { IssueClient } from '../adapters/issue-tracker.interface.js';
import type { GitHubLink, PlanStep, RemoteIssue, SyncTask } from '../types.js';
import { reassignIssue } from './issue-assignee.js';
import {
	issueRef,
	isTaskgraphLabel,
	labelSpec,
	renderIssue
} from './issue-renderer.js';
import { statusToPush } from './issue-status.js';
import { planProjectBoard, syncProjectBoard } from './project-board.js';
import { closingPullRequests } from './push-checks.js';
import { getLink } from './sync-planner.js';

export interface ProgressWrite {
	client: IssueClient;
	repo: string;
	tag: string;
	/** Every task in the tag: the board reads dependency state from them */
	tasks: SyncTask[];
	/** The linked tasks whose progress goes to GitHub */
	targets: Task[];
	labelPrefix: string;
	/** `github.project`; left out without a board */
	project?: unknown;
	writer: Pick<TasksDomain, 'modifyTask'>;
	syncedAt: string;
	/** Filled with each task's status and assignee once GitHub has them */
	sent: Map<string, SentProgress>;
}

const noPause = async () => {};
/** What the outbox entry of `item` holds for GitHub */
export const sentOf = ({ status, assignee }: Task): SentProgress => ({
	status,
	assignee
});
const sameLabels = (a: string[], b: string[]) =>
	[...a].sort().join('\n') === [...b].sort().join('\n');

/**
 * Write each target's status and assignee to its issue and card. A done
 * task whose issue an open pull request will close goes to review, and its
 * issue stays open (#1227). Throws on the first failed write; the tasks
 * written before it are in `sent`
 * @returns Warnings: the board, or an issue that is gone
 */
export async function writeProgress(input: ProgressWrite): Promise<string[]> {
	const { client, repo, tag, labelPrefix: prefix } = input;
	const linkOf = (task: Task) => getLink(task, repo) as GitHubLink;
	const done = input.targets.filter((t) => t.status === 'done');
	const { closing, warnings } = await closingPullRequests(
		client,
		done.map((t) => linkOf(t).issueNumber)
	);
	const steps: PlanStep[] = [];
	for (const task of input.targets) {
		const link = linkOf(task);
		const id = String(task.id);
		// Push leaves imported issues alone, and so does this
		if (link.imported) {
			input.sent.set(id, sentOf(task));
			continue;
		}
		let issue: RemoteIssue;
		try {
			issue = await client.getIssue(link.issueNumber);
		} catch (error) {
			if (!(error instanceof Error) || !/\((404|410)\)/.test(error.message)) {
				throw error;
			}
			warnings.push(
				`Issue ${issueRef(link.issueNumber)} of task ${id} is gone; push recreates it`
			);
			continue;
		}
		const pullRequest =
			task.status === 'done' ? closing.get(link.issueNumber) : undefined;
		const { status, base } = statusToPush(
			task,
			link,
			issue,
			pullRequest,
			prefix
		);
		const rendered = renderIssue(
			{ ...task, status },
			{ tag, labelPrefix: prefix }
		);
		const labels = [
			...rendered.labels,
			...issue.labels.filter((l) => !isTaskgraphLabel(l, prefix))
		];
		if (
			!sameLabels(labels, issue.labels) ||
			issue.state !== rendered.state ||
			issue.stateReason !== rendered.stateReason
		) {
			const missing = rendered.labels.filter((l) => !issue.labels.includes(l));
			if (missing.length > 0) {
				await client.ensureLabels(missing.map((l) => labelSpec(l, prefix)));
			}
			await client.updateIssue(link.issueNumber, {
				labels,
				state: rendered.state,
				stateReason: rendered.stateReason
			});
		}
		const assignee = assigneeOf(task);
		const held =
			assignee === link.assignee
				? link.assignee
				: await reassignIssue(client, noPause, {
						repo,
						number: link.issueNumber,
						base: link.assignee,
						assignee,
						taskId: id
					});
		await input.writer.modifyTask(
			id,
			(current) => {
				const latest = getLink(current as Task, repo);
				if (!latest) return {};
				const { assignee: _, ...rest } = latest;
				const github: GitHubLink = {
					...rest,
					lastPushedStatus: base,
					syncedAt: input.syncedAt,
					...(held && { assignee: held })
				};
				return { metadata: { ...current.metadata, github } };
			},
			tag
		);
		input.sent.set(id, sentOf(task));
		steps.push({
			action: 'update',
			tag,
			taskId: id,
			title: task.title,
			issueNumber: link.issueNumber,
			...(pullRequest !== undefined && { pullRequest })
		});
	}
	if (input.project === undefined || steps.length === 0) return warnings;
	const read = await planProjectBoard(
		client,
		input.project,
		repo,
		steps,
		input.tasks
	);
	warnings.push(...read.warnings);
	if (!read.board) return warnings;
	const board = await syncProjectBoard(
		client,
		read.board,
		repo,
		noPause,
		async ({ task, record }) => {
			await input.writer.modifyTask(
				String(task.id),
				(current) => {
					const link = getLink(current as Task, repo);
					if (!link) return {};
					const github: GitHubLink = { ...link, board: record };
					return { metadata: { ...current.metadata, github } };
				},
				tag
			);
		}
	);
	return [...warnings, ...board.warnings];
}
