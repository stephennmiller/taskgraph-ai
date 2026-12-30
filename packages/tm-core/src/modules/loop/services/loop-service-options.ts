/**
 * @fileoverview The lookups LoopService takes from the domain: tasks, git
 * and complexity scores, each optional
 */

import type { TaskStatus } from '../../../common/types/index.js';
import type { NothingReady } from '../../dependencies/index.js';

export interface LoopServiceOptions {
	projectRoot: string;
	/** The task `taskgraph next` would pick in a tag, checked before a run ends as all_complete */
	findReadyTask?: (tag?: string) => Promise<string | undefined>;
	/** Why no task is ready in a tag, undefined when one is: checked before every session (#1281) */
	whyNothingReady?: (tag?: string) => Promise<NothingReady | undefined>;
	/** Each task's and subtask's status in a tag, compared around every iteration */
	taskStatuses?: (tag?: string) => Promise<Map<string, TaskStatus>>;
	/** The commit HEAD points at (null if none), so a commit counts as progress on a task that takes several iterations */
	headCommit?: () => Promise<string | null>;
	/** A task's complexity score, which picks the iteration's model and effort */
	taskComplexity?: (id: string, tag?: string) => Promise<unknown>;
	/** Set a stuck task to blocked with a note saying why, so the run can move on */
	blockTask?: (id: string, note: string, tag?: string) => Promise<void>;
	/** Add an iteration's cost and time to the task it worked on (TasksDomain.addSpend) */
	recordSpend?: (
		id: string,
		run: { usd?: number; durationMs?: number },
		tag?: string
	) => Promise<unknown>;
	/** Files with uncommitted changes, which an interrupted task may have left */
	uncommittedFiles?: () => Promise<string[]>;
}
