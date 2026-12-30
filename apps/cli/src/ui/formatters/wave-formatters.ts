/**
 * @fileoverview The line under `taskgraph graph` that names what can start:
 *
 *   4 tasks can run now: 2, 3, 4, 9
 *
 * and, when some open tasks can't start even once those are done, why (or
 * just how many, when the reasons differ):
 *
 *   1 task can run now: 5 · 3 blocked, deferred or in review
 *
 * Which tasks those are comes from tm-core's parallelWaves.
 */

import type { ParallelWaves, UnscheduledReason } from '@tm/core';
import { theme } from '../theme.js';

const REASONS: Record<UnscheduledReason, string> = {
	held: 'blocked, deferred or in review',
	cycle: 'in a dependency loop',
	missing: 'missing a dependency',
	waiting: 'waiting on another task'
};

/** `3 blocked, deferred or in review`, or `5 can't start yet` for mixed reasons */
function describeStuck(stuck: ParallelWaves['unscheduled']): string {
	const reasons = new Set(stuck.map(({ reason }) => reason));
	const [only] = reasons;
	return `${stuck.length} ${reasons.size === 1 ? REASONS[only] : "can't start yet"}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Format the line, fitted to `width` (IDs that don't fit end in
 * "…", the first is always kept). Returns null when there's no unfinished work to summarize.
 */
export function formatWaveSummary(
	waves: ParallelWaves,
	width = 80
): string | null {
	const ready = waves.waves[0] ?? [];
	const stuck = waves.unscheduled;
	if (!ready.length && !stuck.length) return null;

	const head = ready.length
		? `${plural(ready.length, 'task')} can run now`
		: 'Nothing can run now';
	const tail = stuck.length ? ` · ${describeStuck(stuck)}` : '';
	if (!ready.length) return theme.muted(head + tail);

	const room = width - head.length - tail.length - 2;
	let ids = ready.join(', ');
	if (ids.length > room) {
		// Always name the first task, so the line keeps a next step even
		// when it is too narrow for more
		const kept = [ready[0]];
		for (const id of ready.slice(1)) {
			if ([...kept, id].join(', ').length + 3 > room) break;
			kept.push(id);
		}
		ids = kept.length < ready.length ? `${kept.join(', ')}, …` : kept[0];
	}
	return `${theme.muted(`${head}:`)} ${ids}${theme.muted(tail)}`;
}
