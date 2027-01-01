/**
 * @fileoverview A stored subtask's title as text, whatever a hand edit left
 */

/** The title to show; `Subtask 2` when the file holds none. Never save it */
export function storedSubtaskTitle(subtask: {
	id: string | number;
	title?: unknown;
}): string {
	return String(subtask.title || `Subtask ${subtask.id}`);
}
