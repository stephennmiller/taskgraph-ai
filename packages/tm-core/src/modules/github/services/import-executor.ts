/**
 * @fileoverview Runs an import plan: links tasks to their issue and adds a
 * linked task for each other issue. Never writes to the tracker
 */

import type { Task } from '../../../common/types/index.js';
import { untrustLoop } from '../../loop/loop-trust.js';
import type { TasksDomain } from '../../tasks/tasks-domain.js';
import { nextTaskId } from '../../tasks/utils/archive.js';
import type { IssueTracker } from '../adapters/issue-tracker.interface.js';
import type { GitHubLink, ImportStep, RemoteIssue } from '../types.js';
import { importedDetails } from './import-planner.js';
import { issueRef } from './issue-renderer.js';

export interface ImportDeps {
	projectRoot: string;
	tasksDomain: Pick<TasksDomain, 'modifyTask' | 'append'>;
	repo: string;
	tag: string;
	/** The tag's tasks */
	inTag: Task[];
	tracker: Pick<IssueTracker, 'name' | 'linkHost'>;
	syncedAt: string;
}

/** Write the plan's links and tasks; each created step gets its new task's ID */
export async function applyImport(
	steps: ImportStep[],
	issues: RemoteIssue[],
	deps: ImportDeps
): Promise<void> {
	const { tasksDomain, tag, inTag, tracker } = deps;
	const byNumber = new Map(issues.map((i) => [i.number, i]));
	const assigneeOf = (step: ImportStep) =>
		byNumber.get(step.issueNumber)?.assignees[0];
	const linkFor = (step: ImportStep): GitHubLink => {
		const issueId = byNumber.get(step.issueNumber)?.id;
		const assignee = assigneeOf(step);
		return {
			repo: deps.repo,
			...(tracker.linkHost && { host: tracker.linkHost }),
			issueNumber: step.issueNumber,
			...(issueId && { issueId }),
			url: step.url,
			syncedAt: deps.syncedAt,
			lastPushedStatus: 'pending',
			bodyHash: '',
			imported: true,
			...(assignee && { assignee })
		};
	};

	for (const step of steps.filter((s) => s.action === 'link')) {
		const task = inTag.find((t) => String(t.id) === step.taskId) as Task;
		await tasksDomain.modifyTask(
			task.id,
			// A task's own assignee stays; the issue's is the base either way
			(current) => {
				const assignee = current.assignee ?? assigneeOf(step);
				return {
					...(assignee && { assignee }),
					metadata: { ...current.metadata, github: linkFor(step) }
				};
			},
			tag
		);
	}

	const creates = steps.filter((s) => s.action === 'create');
	// Anyone who can open an issue wrote these tasks; withdraw loop's
	// approval first, so a failed write can't leave it standing
	if (creates.length > 0) untrustLoop(deps.projectRoot);
	// The store moves an ID that was taken meanwhile or is archived
	const firstId = nextTaskId(inTag.map((t) => t.id));
	const stored = await tasksDomain.append(
		creates.map((step, i) => ({
			id: String(firstId + i),
			title: `${step.title} (${issueRef(step.issueNumber)})`,
			description: `${tracker.name} issue ${issueRef(step.issueNumber)}`,
			details: importedDetails(
				step,
				tracker.name,
				byNumber.get(step.issueNumber)?.body
			),
			testStrategy: '',
			status: 'pending',
			priority: 'medium',
			dependencies: [],
			subtasks: [],
			...(assigneeOf(step) && { assignee: assigneeOf(step) }),
			metadata: { github: linkFor(step) }
		})),
		tag
	);
	creates.forEach((step, i) => {
		step.taskId = String(stored[i].id);
	});
}
