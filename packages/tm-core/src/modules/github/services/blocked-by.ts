/**
 * @fileoverview Plans GitHub's native "blocked by" relationships from task
 * dependencies (#1186). Pure; the push reads and writes them.
 */

import type { IssueRelations } from '../adapters/issue-tracker.interface.js';
import type { BlockedByStep, IssueRef, PlanStep, SyncTask } from '../types.js';
import { getLink } from './sync-planner.js';

/** Issue numbers of every task linked in `repo`: the issues push manages */
export function linkedIssueNumbers(
	tasks: SyncTask[],
	repo: string
): IssueRef[] {
	return tasks.flatMap(({ task }) => {
		const link = getLink(task, repo);
		return link ? [link.issueNumber] : [];
	});
}

/**
 * For each planned task with a linked issue, the blockers to add and remove
 * so the issue's "blocked by" list matches the task's dependencies that have
 * issues. Only blockers linked to a task are removed: one added by hand to
 * any other issue stays. Where the tracker keeps which ones push added,
 * those someone added or took off by hand stay that way too
 * @param tasks Every task loaded, for dependency issue numbers
 * @param relations What GitHub holds, for the linked issues
 */
export function planBlockedBy(
	repo: string,
	steps: PlanStep[],
	tasks: SyncTask[],
	relations: ReadonlyMap<IssueRef, IssueRelations>
): BlockedByStep[] {
	const key = (tag: string, id: string) => `${tag}\u0000${id}`;
	const numbers = new Map<string, IssueRef>();
	for (const { tag, task } of tasks) {
		const link = getLink(task, repo);
		if (link) numbers.set(key(tag, String(task.id)), link.issueNumber);
	}
	const byKey = new Map(tasks.map((t) => [key(t.tag, String(t.task.id)), t]));
	const numberOf = new Map(
		[...relations].map(([number, issue]) => [issue.id, number])
	);

	const result: BlockedByStep[] = [];
	for (const step of steps) {
		if (step.action === 'close') continue;
		const target = byKey.get(key(step.tag, step.taskId));
		const link = target && getLink(target.task, repo);
		// Push never changes an imported issue
		if (!link || link.imported) continue;
		const issue = relations.get(link.issueNumber);
		if (!issue) continue;
		const wanted = new Set(
			(target.task.dependencies ?? [])
				.map((dep) => numbers.get(key(step.tag, String(dep))))
				.filter(
					(n): n is IssueRef =>
						n !== undefined && n !== link.issueNumber && relations.has(n)
				)
		);
		const known = (ids: string[]) =>
			new Set(
				ids
					.map((id) => numberOf.get(id))
					.filter((n): n is IssueRef => n !== undefined)
			);
		const current = known(issue.blockedBy);
		const pushed = known(issue.pushed ?? issue.blockedBy);
		const add = [...wanted].filter((n) => !current.has(n) && !pushed.has(n));
		const remove = [...pushed].filter((n) => !wanted.has(n));
		if (add.length + remove.length > 0) {
			result.push({
				tag: step.tag,
				taskId: step.taskId,
				issueNumber: link.issueNumber,
				add,
				remove
			});
		}
	}
	return result;
}

/** The one warning a push gives when it can't sync "blocked by" relationships */
export function blockedByWarning(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return `Dependencies were not synced as "blocked by" relationships (the issue bodies list them): ${message}`;
}
