/**
 * @fileoverview Next-task selection
 * One rule for which task or subtask to work on next, shared by the service
 * and the legacy scripts so the CLI, MCP and list view never disagree.
 */

import {
	isTaskComplete,
	statusesWhere
} from '../../../common/constants/index.js';
import type { Task, TaskStatus } from '../../../common/types/index.js';
import { createDependencyState } from '../../dependencies/dependency-check.js';
import {
	blockedCount,
	blockedWithinTask,
	buildDependencyGraph,
	resolveSubtaskDependency
} from '../../dependencies/index.js';
import { fullSubtaskId } from '../validation/task-id.js';
import { heldByOther } from './claim-session.js';
import { type ParentDoneGuard, withParentStatus } from './parent-status.js';
import { subtaskInContext } from './subtask-context.js';

export interface SelectNextTaskOptions {
	/**
	 * Who is asking: skip items (and the subtasks of tasks) that a live claim
	 * by anyone else holds. Unset, claims are ignored.
	 */
	claimant?: string;
}

/**
 * Prefers an eligible subtask of an in-progress task (its own and its
 * parent's dependencies satisfied), then the best
 * top-level task: in-progress before pending when it has no subtasks (so a
 * run that stopped mid-task picks it up again), then priority, then how much work it unblocks (in top-level
 * tasks; between subtasks, then how much of their own task), then fewest
 * dependencies, then lowest id.
 * @returns The next item, or null when nothing is eligible
 */
export function selectNextTask(
	tasks: Task[],
	options: SelectNextTaskOptions = {}
): Task | null {
	return rankNextTasks(tasks, options)[0] ?? null;
}

const PICKABLE_STATUSES = statusesWhere('pickable');
/**
 * Every eligible item in `next` order: subtasks of in-progress tasks first,
 * then top-level tasks, each group ranked as selectNextTask describes. The
 * first item is what selectNextTask returns. Subtasks carry dotted IDs
 * ("3.2") and a parentId.
 */
export function rankNextTasks(
	tasks: Task[],
	options: SelectNextTaskOptions = {}
): Task[] {
	const pickable = (status: string) =>
		PICKABLE_STATUSES.includes(status as TaskStatus);
	const { claimant } = options;
	const taken = (item: { metadata?: Record<string, unknown> }) =>
		claimant !== undefined && heldByOther(item.metadata, claimant);
	const graph = buildDependencyGraph(tasks);
	const blockedCounts = blockedCount(tasks, graph);
	const blocks = (task: Task) => blockedCounts.get(String(task.id)) ?? 0;
	const siblingCounts = blockedWithinTask(tasks, graph);
	const blocksSiblings = (task: Task) =>
		siblingCounts.get(String(task.id)) ?? 0;
	const priorityValues = { critical: 4, high: 3, medium: 2, low: 1 };

	// Same rule as `why` and `graph`; sees every task, so a done subtask of a
	// task in review counts as done
	const dependencyState = createDependencyState(tasks);
	const satisfied = (taskId: string, depId: unknown) =>
		dependencyState(taskId, String(depId)) === 'satisfied';

	// 1) Look for eligible subtasks from in-progress parent tasks
	const candidateSubtasks: Array<Task & { parentId?: string }> = [];

	tasks
		.filter((t) => t.status === 'in-progress' && Array.isArray(t.subtasks))
		.forEach((parent) => {
			// A subtask also waits on what its parent waits on (not on the
			// parent listing itself), as `why` shows it
			const parentId = String(parent.id);
			const parentDepsSatisfied = (parent.dependencies ?? [])
				.map(String)
				.filter((depId) => depId !== parentId)
				.every((depId) => satisfied(parentId, depId));
			if (!parentDepsSatisfied || taken(parent)) return;
			parent.subtasks!.forEach((st) => {
				const stStatus = (st.status || 'pending').toLowerCase();
				if (!pickable(stStatus) || taken(st)) return;

				const fullDeps =
					st.dependencies?.map((d) => resolveSubtaskDependency(parent.id, d)) ??
					[];
				const depsSatisfied =
					fullDeps.length === 0 ||
					fullDeps.every((depId) => satisfied(`${parentId}.${st.id}`, depId));

				if (depsSatisfied) {
					candidateSubtasks.push({
						...subtaskInContext(parent, st),
						subtasks: []
					} as Task & { parentId: string });
				}
			});
		});

	// Sort by priority → blocked count → work of the same task it holds up →
	// dependency count → parent ID → subtask ID
	candidateSubtasks.sort((a, b) => {
		const pa = priorityValues[a.priority as keyof typeof priorityValues] ?? 2;
		const pb = priorityValues[b.priority as keyof typeof priorityValues] ?? 2;
		if (pb !== pa) return pb - pa;

		if (blocks(a) !== blocks(b)) return blocks(b) - blocks(a);

		if (blocksSiblings(a) !== blocksSiblings(b)) {
			return blocksSiblings(b) - blocksSiblings(a);
		}

		if (a.dependencies!.length !== b.dependencies!.length) {
			return a.dependencies!.length - b.dependencies!.length;
		}

		// Compare parent then subtask ID numerically
		const [aPar, aSub] = String(a.id).split('.').map(Number);
		const [bPar, bSub] = String(b.id).split('.').map(Number);
		if (aPar !== bPar) return aPar - bPar;
		return aSub - bSub;
	});

	// 2) Then top-level tasks
	const eligibleTasks = tasks.filter((task) => {
		const status = (task.status || 'pending').toLowerCase();
		if (!pickable(status) || taken(task)) return false;

		const deps = task.dependencies ?? [];
		return deps.every((depId) => satisfied(String(task.id), depId));
	});

	// Sort in-progress first (a run that stopped mid-task resumes it, #951)
	// → priority → blocked count → dependency count → task ID. A task with
	// subtasks is worked through them, which already come first.
	const started = (task: Task) =>
		(task.status || '').toLowerCase() === 'in-progress' &&
		!task.subtasks?.length
			? 1
			: 0;
	eligibleTasks.sort((a, b) => {
		if (started(a) !== started(b)) return started(b) - started(a);
		const pa = priorityValues[a.priority as keyof typeof priorityValues] ?? 2;
		const pb = priorityValues[b.priority as keyof typeof priorityValues] ?? 2;
		if (pb !== pa) return pb - pa;

		if (blocks(a) !== blocks(b)) return blocks(b) - blocks(a);

		const da = (a.dependencies ?? []).length;
		const db = (b.dependencies ?? []).length;
		if (da !== db) return da - db;

		return Number(a.id) - Number(b.id);
	});

	return [...candidateSubtasks, ...eligibleTasks];
}

/** A task or subtask that a status change made ready */
export interface ReadyTask {
	id: string;
	title: string;
}

/**
 * The items `next` can pick in `after` but not in `before`, in `next` order:
 * what a change (such as marking a task done) made ready. Pass both views
 * with archived dependencies satisfied, as getNext reads them.
 */
export function newlyReadyTasks(before: Task[], after: Task[]): ReadyTask[] {
	const wasReady = new Set(rankNextTasks(before).map((t) => String(t.id)));
	return rankNextTasks(after)
		.filter((t) => !wasReady.has(String(t.id)))
		.map((t) => ({ id: String(t.id), title: t.title }));
}

/** What is still open under a task or subtask that was marked done */
export interface UnfinishedWork {
	taskId: string;
	/** Its dependencies that aren't done, by full ID */
	dependencies: string[];
	/** Its subtasks that aren't done, by full ID */
	subtasks: string[];
}

/**
 * The open dependencies and subtasks of each ID marked done, for those that
 * have any. Done is allowed over them; this only lets the caller say so.
 * `tasks` as after the change, with archived dependencies satisfied.
 */
export function unfinishedUnderDone(
	tasks: Task[],
	doneIds: string[]
): UnfinishedWork[] {
	const stateOf = createDependencyState(tasks);
	return doneIds.flatMap((taskId) => {
		const [parentId, subtaskId] = taskId.split('.');
		const parent = tasks.find((t) => String(t.id) === parentId);
		const subtask = parent?.subtasks?.find((s) => String(s.id) === subtaskId);
		const item = subtaskId === undefined ? parent : subtask;
		if (!parent || !item) return [];
		const dependencies = (item.dependencies ?? [])
			.map((dep) =>
				subtask ? resolveSubtaskDependency(parent.id, dep) : String(dep)
			)
			.filter((dep) => stateOf(taskId, dep) === 'open');
		const subtasks = subtask
			? []
			: (parent.subtasks ?? [])
					.filter((s) => !isTaskComplete(s.status ?? 'pending'))
					.map((s) => fullSubtaskId(parent.id, s.id));
		return dependencies.length + subtasks.length > 0
			? [{ taskId, dependencies, subtasks }]
			: [];
	});
}

/**
 * The items `next` would pick one after another, up to `limit`, if each were
 * marked done as it was picked: the order a loop run works them in when
 * every session finishes its task. A subtask's parent settles as set-status
 * settles it (`guardDone`: its own checklist); a task picked whole is done
 * with its subtasks. Read only: it works on a copy.
 */
export function nextTaskSequence(
	tasks: Task[],
	limit: number,
	options: SelectNextTaskOptions & { guardDone?: ParentDoneGuard } = {}
): Task[] {
	const view = structuredClone(tasks);
	const order: Task[] = [];
	while (order.length < limit) {
		const pick = selectNextTask(view, options);
		if (!pick) break;
		order.push(pick);
		const [parentId, subId] = String(pick.id).split('.');
		const parent = view.find((t) => String(t.id) === parentId);
		if (!parent) break;
		if (subId === undefined) {
			parent.status = 'done';
			for (const st of parent.subtasks ?? []) st.status = 'done';
			continue;
		}
		const sub = parent.subtasks?.find((st) => String(st.id) === subId);
		if (sub) sub.status = 'done';
		view[view.indexOf(parent)] = withParentStatus(
			parent,
			options.guardDone,
			true
		);
	}
	return order;
}
