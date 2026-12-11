/**
 * @fileoverview Three-way merge of archive.json for the Git merge driver
 */

import { archivedTasksById } from '../../tasks/utils/archive.js';
import { mergeTasksJson, type TasksMergeResult } from './merge-tasks-json.js';

/**
 * Merge three versions of archive.json: tags and tasks as in tasks.json, but
 * no task is renumbered, since tasks.json may depend on an archived ID.
 *
 * @param options.tasks - This branch's tasks.json. A task the incoming branch
 *   archived under an ID this branch gave a different task (another title) is
 *   reported as an `archived-theirs` conflict: moving this branch's task
 *   means rewriting tasks.json, which this merge can't do. A task with
 *   another `createdAt` isn't: the tasks.json merge moves it (#1254).
 */
export function mergeArchiveJson(
	base: unknown,
	ours: unknown,
	theirs: unknown,
	options: { tasks?: unknown } = {}
): TasksMergeResult {
	const result = mergeTasksJson(base, ours, theirs, { renumber: false });
	const tags = theirs && typeof theirs === 'object' ? Object.keys(theirs) : [];
	for (const tag of tags) {
		const before = archivedTasksById(base, tag).tasks;
		// tasks.json has the archive's shape: { <tag>: { tasks } }
		const live = archivedTasksById(options.tasks, tag).tasks;
		for (const [id, archived] of archivedTasksById(theirs, tag).tasks) {
			const here = live.get(id);
			if (before.has(id) || !here || here.title === archived.title) continue;
			// Created apart from the archived task, it's new on this branch, and
			// the tasks.json merge already moves it off the ID (#1254)
			if (
				typeof here.createdAt === 'string' &&
				typeof archived.createdAt === 'string' &&
				here.createdAt !== archived.createdAt
			) {
				continue;
			}
			result.conflicts.push({
				tag,
				id,
				field: '',
				kind: 'archived-theirs',
				ours: here,
				theirs: archived
			});
		}
	}
	return result;
}
