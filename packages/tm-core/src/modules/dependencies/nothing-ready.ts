/**
 * @fileoverview Why `next` finds nothing in a tag, as one thing to act on:
 * the tag is empty, everything is finished, or the open tasks wait on a task
 * in review, a blocked or deferred one, a missing ID or each other.
 */

import { isTaskComplete } from '../../common/constants/index.js';
import type { Task, TaskStatus } from '../../common/types/index.js';
import { type BlockerKind, explainBlockers } from './explain-blockers.js';

/** The task that holds the rest up, named so the user can act on it */
interface NothingReadyBlocker {
	id: string;
	/** Absent for an ID that matches no task */
	status?: TaskStatus;
	kind: BlockerKind;
	/** For `cycle`: every task in the loop */
	cycle?: string[];
	/** For `in-progress`: who claimed it */
	claimedBy?: string;
	/** Open tasks that wait on it */
	waiting: string[];
}

export type NothingReady =
	/** Every task and subtask is done or cancelled */
	| { reason: 'complete' }
	/** The tag has no tasks */
	| { reason: 'empty' }
	| { reason: 'waiting'; blocker: NothingReadyBlocker };

/** Which kind to name first: the one a person clears soonest */
const KIND_ORDER: BlockerKind[] = [
	'review',
	'stalled',
	'missing',
	'cycle',
	'in-progress',
	'ready'
];

const STATUS_KINDS = new Map<TaskStatus, BlockerKind>([
	['review', 'review'],
	['blocked', 'stalled'],
	['deferred', 'stalled'],
	['in-progress', 'in-progress']
]);

/**
 * Explain a tag `next` has no pick in. Pass the dependency view (archived
 * dependencies taken out), only when selectNextTask gave nothing.
 */
export function explainNothingReady(tasks: Task[]): NothingReady {
	if (!tasks.length) return { reason: 'empty' };

	const claims = new Map<string, unknown>();
	const blockers = new Map<string, NothingReadyBlocker>();
	const name = (
		cause: Omit<NothingReadyBlocker, 'waiting'>,
		waiting?: string
	): void => {
		const key = cause.cycle ? `cycle:${cause.cycle[0]}` : cause.id;
		const known = blockers.get(key) ?? { ...cause, waiting: [] };
		blockers.set(key, known);
		if (waiting !== undefined && waiting !== cause.id) {
			known.waiting.push(waiting);
		}
	};
	/** An open item that waits on nothing: its own status or claim is why */
	const itself = (id: string, status: TaskStatus) =>
		name({ id, status, kind: STATUS_KINDS.get(status) ?? 'ready' });

	for (const task of tasks) {
		const id = String(task.id);
		claims.set(id, task.metadata?.claimedBy);
		const open = (task.subtasks ?? []).filter((s) => !isTaskComplete(s.status));
		for (const sub of open) {
			claims.set(`${id}.${sub.id}`, sub.metadata?.claimedBy);
		}
		if (isTaskComplete(task.status)) {
			// `next` doesn't offer the open subtasks of a finished task
			for (const sub of open) itself(`${id}.${sub.id}`, sub.status);
			continue;
		}
		const kind = STATUS_KINDS.get(task.status);
		if (kind === 'review' || kind === 'stalled') {
			itself(id, task.status);
			continue;
		}
		const { rootCauses } = explainBlockers(tasks, id);
		if (!rootCauses.length) itself(id, task.status);
		for (const { id: causeId, status, kind, cycle } of rootCauses) {
			name({ id: causeId, status, kind, ...(cycle ? { cycle } : {}) }, id);
		}
	}

	const rank = (b: NothingReadyBlocker) =>
		(b.waiting.length ? 0 : KIND_ORDER.length) + KIND_ORDER.indexOf(b.kind);
	const [blocker] = [...blockers.values()].sort((a, b) => rank(a) - rank(b));
	if (!blocker) return { reason: 'complete' };
	const claimedBy = claims.get(blocker.id);
	return {
		reason: 'waiting',
		blocker: {
			...blocker,
			...(blocker.kind === 'in-progress' && typeof claimedBy === 'string'
				? { claimedBy }
				: {})
		}
	};
}
