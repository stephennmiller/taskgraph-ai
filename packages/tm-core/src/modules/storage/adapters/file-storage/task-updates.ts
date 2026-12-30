/**
 * @fileoverview In-memory status and field updates for one task or subtask,
 * and free IDs for appended tasks.
 * FileStorage runs these inside its locked read-modify-write; a returned
 * `tasks: null` means nothing changed.
 */

import {
	ERROR_CODES,
	TaskGraphError
} from '../../../../common/errors/taskgraph-error.js';
import type {
	TaskFieldUpdates,
	UpdateStatusOptions,
	UpdateStatusResult
} from '../../../../common/interfaces/storage.interface.js';
import type {
	Subtask,
	Task,
	TaskStatus
} from '../../../../common/types/index.js';
import { archiveTag, nextTaskId } from '../../../tasks/utils/archive.js';
import { releaseClaimIfGivenUp } from '../../../tasks/utils/claim.js';
import { claimOnStart } from '../../../tasks/utils/claim-session.js';
import {
	reopensDoneParent,
	withParentStatus
} from '../../../tasks/utils/parent-status.js';

type Outcome<R> = { tasks: Task[] | null; result: R };

/**
 * A missing task or subtask. Coded so callers can tell it apart from storage
 * failures; `userMessage` drops detail the ID already carries.
 */
export function taskNotFound(
	message: string,
	userMessage = message
): TaskGraphError {
	return new TaskGraphError(message, ERROR_CODES.TASK_NOT_FOUND, {
		userMessage
	});
}

/**
 * Set the same status on several tasks or subtasks, in order, adjusting
 * each subtask's parent as it goes. Throws on the first missing id or
 * refused done, before returning, so the caller can save nothing.
 * The `tasks` array it was given is left unchanged.
 */
export function setTaskStatusesIn(
	tasks: Task[],
	taskIds: string[],
	newStatus: TaskStatus,
	options: UpdateStatusOptions
): Outcome<UpdateStatusResult[]> {
	let current: Task[] | null = null;
	const results: UpdateStatusResult[] = [];
	for (const taskId of taskIds) {
		let outcome: Outcome<UpdateStatusResult>;
		try {
			outcome = setTaskStatusIn(current ?? tasks, taskId, newStatus, options);
		} catch (error) {
			throw statusErrorFor(error, taskId);
		}
		if (outcome.tasks) current = outcome.tasks;
		results.push(outcome.result);
	}
	return { tasks: current, result: results };
}

/** Name the id that stopped a batch, so callers can report it */
function statusErrorFor(error: unknown, taskId: string): Error {
	if (error instanceof TaskGraphError) {
		return typeof error.context.taskId === 'string'
			? error
			: error.withContext({ taskId });
	}
	if (error instanceof Error) return Object.assign(error, { taskId });
	return Object.assign(new Error(String(error)), { taskId });
}

/**
 * The item with the caller's claim when it was set in-progress for them;
 * unchanged, with `heldBy` on the result, while someone else holds it
 */
function claimStarted<T extends Task | Subtask>(
	item: T,
	started: boolean,
	{ claim }: UpdateStatusOptions,
	result: UpdateStatusResult
): T {
	if (!claim || result.newStatus !== 'in-progress') return item;
	const { item: claimed, heldBy } = claimOnStart(item, { ...claim, started });
	if (heldBy) result.heldBy = heldBy;
	return claimed;
}

/**
 * Set a task or subtask's status, adjusting a subtask's parent to match
 */
export function setTaskStatusIn(
	tasks: Task[],
	taskId: string,
	newStatus: TaskStatus,
	options: UpdateStatusOptions
): Outcome<UpdateStatusResult> {
	// Check if this is a subtask (contains a dot)
	if (taskId.includes('.')) {
		return setSubtaskStatusIn(tasks, taskId, newStatus, options);
	}

	// Handle regular task update
	const taskIndex = tasks.findIndex((t) => String(t.id) === String(taskId));

	if (taskIndex === -1) {
		throw taskNotFound(`Task ${taskId} not found`);
	}

	const oldStatus = tasks[taskIndex].status;
	const result: UpdateStatusResult = {
		success: true,
		oldStatus,
		newStatus,
		taskId: String(taskId)
	};
	if (oldStatus === newStatus) {
		const item = tasks[taskIndex];
		const claimed = claimStarted(item, true, options, result);
		if (claimed === item) return { tasks: null, result };
		const updated = [...tasks];
		updated[taskIndex] = claimed;
		return { tasks: updated, result };
	}
	if (newStatus === 'done') {
		const refusal = options.guardDone?.(
			tasks[taskIndex],
			String(taskId),
			false
		);
		if (refusal) throw refusal;
	}

	const updated = [...tasks];
	updated[taskIndex] = claimStarted(
		releaseClaimIfGivenUp(
			{
				...tasks[taskIndex],
				status: newStatus,
				updatedAt: new Date().toISOString()
			},
			newStatus
		),
		false,
		options,
		result
	);
	return { tasks: updated, result };
}

/**
 * Update subtask status within file storage - handles parent status auto-adjustment
 */
function setSubtaskStatusIn(
	tasks: Task[],
	subtaskId: string,
	newStatus: TaskStatus,
	options: UpdateStatusOptions
): { tasks: Task[] | null; result: UpdateStatusResult } {
	const parts = subtaskId.split('.');
	if (parts.length !== 2) {
		throw new Error(
			`Invalid subtask ID format: ${subtaskId}. Expected format: parentId.subtaskId`
		);
	}

	const [parentId, subIdRaw] = parts;
	const subId = subIdRaw.trim();
	if (!/^\d+$/.test(subId)) {
		throw new Error(
			`Invalid subtask ID: ${subId}. Subtask ID must be a positive integer.`
		);
	}
	const subtaskNumericId = Number(subId);

	const parentTaskIndex = tasks.findIndex(
		(t) => String(t.id) === String(parentId)
	);

	if (parentTaskIndex === -1) {
		throw taskNotFound(
			`Parent task ${parentId} not found`,
			`Task ${parentId} not found`
		);
	}

	const parentTask = {
		...tasks[parentTaskIndex],
		subtasks: [...(tasks[parentTaskIndex].subtasks ?? [])]
	};

	// Find the subtask within the parent task
	const subtaskIndex = parentTask.subtasks.findIndex(
		(st) => Number(st.id) === subtaskNumericId
	);

	if (subtaskIndex === -1) {
		throw taskNotFound(
			`Subtask ${subtaskId} not found in parent task ${parentId}`,
			`Subtask ${subtaskId} not found`
		);
	}

	const oldStatus = parentTask.subtasks[subtaskIndex].status || 'pending';
	const result: UpdateStatusResult = {
		success: true,
		oldStatus,
		newStatus,
		taskId: subtaskId
	};
	if (oldStatus === newStatus) {
		const item = parentTask.subtasks[subtaskIndex];
		const claimed = claimStarted(item, true, options, result);
		if (claimed === item) return { tasks: null, result };
		parentTask.subtasks[subtaskIndex] = claimed;
		const updated = [...tasks];
		updated[parentTaskIndex] = parentTask;
		return { tasks: updated, result };
	}
	if (newStatus === 'done') {
		const refusal = options.guardDone?.(
			parentTask.subtasks[subtaskIndex],
			subtaskId,
			false
		);
		if (refusal) throw refusal;
	}

	const now = new Date().toISOString();

	// Update the subtask status
	parentTask.subtasks[subtaskIndex] = claimStarted(
		releaseClaimIfGivenUp(
			{
				...parentTask.subtasks[subtaskIndex],
				status: newStatus,
				updatedAt: now
			},
			newStatus
		),
		false,
		options,
		result
	);

	// The parent follows its subtasks; one set back can make it pending again.
	// Closing or holding a leftover subtask of a parent marked done never
	// reopens it (#1107)
	const settled =
		parentTask.status === 'done' && !reopensDoneParent(oldStatus, newStatus)
			? parentTask
			: withParentStatus(
					parentTask,
					(parent) => options.guardDone?.(parent, String(parent.id), true),
					true
				);
	const updated = [...tasks];
	updated[parentTaskIndex] = { ...settled, updatedAt: now };

	return { tasks: updated, result };
}

/**
 * Merge the fields `change` returns into one task or subtask
 */
export function modifyTaskIn(
	tasks: Task[],
	taskId: string,
	change: (task: Task | Subtask, isSubtask: boolean) => TaskFieldUpdates
): Outcome<Task | Subtask> {
	const parts = taskId.split('.');
	if (parts.length > 2) {
		throw taskNotFound(
			`Task ${taskId} not found: sub-subtask IDs aren't supported`,
			`Task ${taskId} not found`
		);
	}
	const [parentId, subId] = parts;
	const taskIndex = tasks.findIndex((t) => String(t.id) === String(parentId));
	if (taskIndex === -1) {
		throw taskNotFound(`Task ${parentId} not found`);
	}
	const now = new Date().toISOString();
	const updated = [...tasks];

	if (subId === undefined) {
		const saved: Task = {
			...tasks[taskIndex],
			...change(tasks[taskIndex], false),
			updatedAt: now
		};
		updated[taskIndex] = saved;
		return { tasks: updated, result: saved };
	}

	const subtasks = [...(tasks[taskIndex].subtasks ?? [])];
	const subIndex = subtasks.findIndex((st) => String(st.id) === subId);
	if (subIndex === -1) {
		throw taskNotFound(
			`Subtask ${taskId} not found in parent task ${parentId}`,
			`Subtask ${taskId} not found`
		);
	}
	const saved: Subtask = {
		...subtasks[subIndex],
		...change(subtasks[subIndex], true),
		updatedAt: now
	};
	subtasks[subIndex] = saved;
	updated[taskIndex] = { ...tasks[taskIndex], subtasks, updatedAt: now };
	return { tasks: updated, result: saved };
}

/**
 * Append `tasks` to `existing`. A task whose ID is in use, or reserved by the
 * tag's archive (at or below its `highestId`) or by `usedBefore`, gets the
 * next free ID; dependencies on it are not rewritten. `result` holds the
 * appended tasks.
 * @param usedBefore - The tag's high-water mark in tasks.json (highestTaskId)
 */
export function withFreeIds(
	existing: Task[],
	tasks: Task[],
	archive: unknown,
	tag: string,
	usedBefore = 0
): { tasks: Task[]; result: Task[] } {
	const highestId = Math.max(
		archiveTag(archive, tag).metadata.highestId,
		usedBefore
	);
	const taken = new Set(existing.map((t) => String(t.id)));
	const now = new Date().toISOString();
	const added = tasks.map((task) => {
		const free = !taken.has(String(task.id)) && !(Number(task.id) <= highestId);
		const id = free ? task.id : String(nextTaskId(taken, highestId));
		taken.add(String(id));
		// show's commit lookup starts here, so a reused ID skips the old task's commits (#1015)
		return { ...task, id, createdAt: task.createdAt || now };
	});
	return { tasks: [...existing, ...added], result: added };
}
