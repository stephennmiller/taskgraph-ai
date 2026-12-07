/**
 * @fileoverview Pure GitHub issue -> task status mapping (the inverse of what
 * issue-renderer.ts writes)
 */

import { statusesWhere } from '../../../common/constants/index.js';
import type { TaskStatus } from '../../../common/types/index.js';
import { normalizeTaskStatus } from '../../tasks/utils/legacy-status.js';
import type { RemoteIssue } from '../types.js';
import { DEFAULT_LABEL_PREFIX, ownedPrefixes } from './issue-renderer.js';

/** Statuses the renderer puts on an open issue as a label */
const OPEN_STATUSES = statusesWhere('open');

/**
 * Whether two statuses match. A link's lastPushedStatus is stored as pushed,
 * so one saved by an older version can hold an older spelling.
 */
export function sameStatus(a: TaskStatus, b: TaskStatus): boolean {
	return normalizeTaskStatus(a) === normalizeTaskStatus(b);
}

/**
 * The task status an issue stands for. A closed issue is done (or cancelled
 * when closed as not planned) whatever its labels say. An open issue takes its
 * status label; with none, someone reopened it, so it is pending. When several
 * status labels are present, the one that differs from `base` wins, because
 * that is the one a person added. Labels with the default `taskgraph` prefix
 * count too, so issues not yet relabelled after a prefix change don't read
 * as pending.
 */
export function statusFromIssue(
	issue: RemoteIssue,
	base?: TaskStatus,
	labelPrefix = DEFAULT_LABEL_PREFIX
): TaskStatus {
	if (issue.state === 'closed') {
		return issue.stateReason === 'not_planned' ? 'cancelled' : 'done';
	}
	// shortcut: the default prefix is read for every custom one; drop it a release after labelPrefix ships (#1190)
	// GitHub label names are case-insensitive, so `TG:status/x` is `tg:status/x`
	const prefixes = ownedPrefixes(labelPrefix).map(
		(p) => `${p.toLowerCase()}:status/`
	);
	const fromLabels = issue.labels
		.flatMap((label) =>
			prefixes
				.filter((p) => label.toLowerCase().startsWith(p))
				.map((p) => label.slice(p.length))
		)
		.filter((status): status is TaskStatus =>
			OPEN_STATUSES.includes(status as TaskStatus)
		);
	if (fromLabels.length === 0) return 'pending';
	if (fromLabels.length > 1 && base) {
		const added = fromLabels.find((status) => !sameStatus(status, base));
		if (added) return added;
	}
	return fromLabels[0];
}
