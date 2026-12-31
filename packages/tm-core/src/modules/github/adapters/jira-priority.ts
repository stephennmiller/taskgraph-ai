/**
 * @fileoverview Task priorities as Jira's, matched by name
 */

import type { TaskPriority } from '../../../common/types/index.js';

export interface JiraPriority {
	id: string;
	name: string;
}

/** What Jira's own schemes call each priority, likeliest first */
const NAMES: Record<TaskPriority, string[]> = {
	critical: ['Critical', 'Highest', 'Blocker'],
	high: ['High', 'Major'],
	medium: ['Medium', 'Normal'],
	low: ['Low', 'Minor']
};

/**
 * The Jira priority for a task's, by the name config gives it or a usual
 * one; undefined when the project has neither
 */
export function pickPriority(
	priority: TaskPriority,
	offered: JiraPriority[],
	names: ReadonlyMap<TaskPriority, string>
): JiraPriority | undefined {
	const named = names.get(priority);
	return (named === undefined ? NAMES[priority] : [named])
		.map((name) =>
			offered.find((p) => p.name.toLowerCase() === name.toLowerCase())
		)
		.find(Boolean);
}
