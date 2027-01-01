/**
 * @fileoverview Task ID validation utilities
 *
 * Supported formats:
 * - Main tasks: "1", "2", "15"
 * - Subtasks: "1.2", "15.3"
 * - Sub-subtasks: "1.2.3", "15.3.1"
 */

import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';

/**
 * Pattern for validating a single task ID
 * - Numeric: "1", "15", "999"
 * - Numeric subtasks: "1.2", "1.2.3" (multi-level supported)
 */
export const TASK_ID_PATTERN = /^\d+(\.\d+)*$/;

/**
 * Validates a single task ID string
 *
 * @param id - The task ID to validate
 * @returns True if the ID is valid
 *
 * @example
 * ```typescript
 * isValidTaskIdFormat("1");        // true
 * isValidTaskIdFormat("1.2");      // true
 * isValidTaskIdFormat("1.2.3");    // true (multi-level subtasks)
 * isValidTaskIdFormat("ABC-1");    // false (prefixed IDs are not supported)
 * isValidTaskIdFormat("abc");      // false
 * ```
 */
export function isValidTaskIdFormat(id: string): boolean {
	return TASK_ID_PATTERN.test(id);
}

/** What people put before the number: `#3`, `T3`, `TASK-3`, `task 3` */
const ID_PREFIX = /^(#|t(ask)?[-_# ]?)(?=\d)/i;

/**
 * The form tasks.json stores a task or subtask ID in, so every command reads
 * `03`, `#3` and `TASK-3` as task 3 and `1.03` as subtask 1.3. Undefined for
 * anything else (`1.1x`, `2.`, `1.2.3`, `PROJ-3`), which names no task.
 *
 * @example
 * ```typescript
 * canonicalTaskId(" 03 ");  // "3"
 * canonicalTaskId("01.03"); // "1.3"
 * canonicalTaskId("#3");    // "3"
 * canonicalTaskId("1.1x");  // undefined
 * ```
 */
export function canonicalTaskId(id: string | number): string | undefined {
	const text = String(id).trim().replace(ID_PREFIX, '');
	if (!/^\d+(\.\d+)?$/.test(text)) return undefined;
	return (
		text
			.split('.')
			// Drop leading zeros as text: parseInt rounds a long ID
			.map((part) => part.replace(/^0+(?=\d)/, ''))
			.join('.')
	);
}

/**
 * Whether a canonical ID can be given to a task or subtask: every part is 1
 * or more and short enough (15 digits) that the next ID after it is still an
 * exact number. `0`, `4.0` and `99999999999999999999` are not (#1096).
 */
export function isAssignableTaskId(id: string): boolean {
	return /^[1-9]\d{0,14}(\.[1-9]\d{0,14})?$/.test(id);
}

/** canonicalTaskId, or the ID trimmed when it isn't one, for lookups to miss */
export function normalizeTaskId(id: string | number): string {
	return canonicalTaskId(id) ?? String(id).trim();
}

/** The fix for an ID that isn't one, as the CLI prints it */
const TASK_ID_HINT = 'Use a number like `3`, or `3.1` for a subtask';

/**
 * Parse and validate comma-separated task IDs, all of them before any is
 * used, so a typo in one changes nothing
 *
 * @param input - Comma-separated task ID string
 * @returns The IDs as tasks.json stores them
 * @throws TaskGraphError (VALIDATION_ERROR, with a `hint`) naming every
 *   invalid ID, or when no ID is given
 *
 * @example
 * ```typescript
 * parseTaskIds("1, 2, 3");     // ["1", "2", "3"]
 * parseTaskIds("1.2,TASK-3");  // ["1.2", "3"]
 * parseTaskIds("abc");         // throws: "abc" isn't a task ID
 * parseTaskIds("1.2.3");       // throws: subtasks are one level deep
 * ```
 */
export function parseTaskIds(input: string): string[] {
	const ids = input
		.split(',')
		.map((id) => id.trim())
		.filter((id) => id.length > 0);

	if (ids.length === 0) {
		throw errorWithHint(
			ERROR_CODES.VALIDATION_ERROR,
			'No task ID given',
			TASK_ID_HINT
		);
	}

	const invalidIds = ids.filter((id) => canonicalTaskId(id) === undefined);
	if (invalidIds.length > 0) {
		const quoted = invalidIds.map((id) => `"${id}"`).join(', ');
		throw errorWithHint(
			ERROR_CODES.VALIDATION_ERROR,
			invalidIds.length === 1
				? `${quoted} isn't a task ID`
				: `${quoted} aren't task IDs`,
			TASK_ID_HINT
		);
	}

	return ids.map(normalizeTaskId);
}

/**
 * Extract parent task ID from a subtask ID
 *
 * @param taskId - Task ID (e.g., "1.2.3")
 * @returns Parent ID (e.g., "1") or the original ID if not a subtask
 *
 * @example
 * ```typescript
 * extractParentId("1.2.3");  // "1"
 * extractParentId("1.2");    // "1"
 * extractParentId("1");      // "1"
 * ```
 */
export function extractParentId(taskId: string): string {
	const parts = taskId.split('.');
	return parts[0];
}

/**
 * Check if a task ID represents a subtask
 *
 * @param taskId - Task ID to check
 * @returns True if the ID contains a dot (subtask notation)
 *
 * @example
 * ```typescript
 * isSubtaskId("1.2");   // true
 * isSubtaskId("1.2.3"); // true
 * isSubtaskId("1");     // false
 * ```
 */
export function isSubtaskId(taskId: string): boolean {
	return taskId.includes('.');
}

/**
 * The full dotted ID of a subtask. Stored subtasks usually carry only their
 * own number (`2`), but some already hold the dotted form (`"3.2"`).
 *
 * @example
 * ```typescript
 * fullSubtaskId(3, 2);     // "3.2"
 * fullSubtaskId(3, "3.2"); // "3.2"
 * ```
 */
export function fullSubtaskId(
	parentId: string | number,
	subtaskId: string | number
): string {
	const id = String(subtaskId);
	return isSubtaskId(id) ? id : `${parentId}.${id}`;
}
