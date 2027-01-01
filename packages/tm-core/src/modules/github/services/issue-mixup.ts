/**
 * @fileoverview `#12` and `TASK-12` name task 12, and can also be how the
 * tracker names an issue that belongs to another task
 */

import { canonicalTaskId } from '../../tasks/validation/task-id.js';
import type { SyncTask } from '../types.js';
import { ISSUE_REF } from './import-planner.js';
import { issueRef } from './issue-renderer.js';
import { storedLink } from './sync-planner.js';

/** A typed ID that is the name of another task's issue */
export interface IssueMixup {
	/** What was typed */
	typed: string;
	/** The task ID it would be read as */
	readAs: string;
	/** The task whose issue it is */
	task: { id: string; title: string; tag: string };
}

/** Typed forms a tracker uses too; a plain number is always a task */
const MAY_BE_ISSUE = /^(#|T-|TASK-)\d+$/i;

/** The words that could name a task or an issue */
export function issueLikeWords(words: readonly string[]): string[] {
	return words
		.flatMap((word) => word.split(','))
		.map((word) => word.trim())
		.filter((word) => MAY_BE_ISSUE.test(word));
}

/**
 * The first of `words` that names the issue of a task with another ID, by
 * that task's link or the `(#12)` its title ends in
 */
export function findIssueMixup(
	words: readonly string[],
	tasks: readonly SyncTask[]
): IssueMixup | undefined {
	for (const typed of issueLikeWords(words)) {
		const ref = typed.toUpperCase();
		const readAs = canonicalTaskId(typed) as string;
		const holders = tasks.filter(({ task }) => {
			const link = storedLink(task);
			return (
				(link && issueRef(link.issueNumber) === ref) ||
				ISSUE_REF.exec(task.title ?? '')?.[1] === ref
			);
		});
		const [holder] = holders;
		if (!holder || holders.some(({ task }) => String(task.id) === readAs)) {
			continue;
		}
		const { tag, task } = holder;
		return {
			typed,
			readAs,
			task: { id: String(task.id), title: task.title, tag }
		};
	}
	return undefined;
}
