/**
 * @fileoverview What `loop` prints when it stops for a reason outside the
 * tasks it ran. No task is ready (#1281), under the summary line:
 *
 *   No task is ready to work on
 *   Task 1 is in review; task 2 waits on it
 *   Next: check it, then taskgraph set-status --id=1 --status=done
 *
 * or Claude Code can't work on any of them (#1280):
 *
 *   ✗ Iteration 1 failed: You've hit your session limit · resets 3:45pm · 2s
 *
 *   ✗ Loop failed · 0 tasks completed in 1 iteration · 2s
 *   Next: run taskgraph loop again once the limit resets
 */

import type { LoopOutage, LoopResult, NothingReady } from '@tm/core';
import chalk from 'chalk';
import { wrapLine } from '../layout/helpers.js';
import { theme } from '../theme.js';
import { fit, plural } from './text-formatters.js';

const id = (text: string) => fit(text, 20);

type Blocker = Extract<NothingReady, { reason: 'waiting' }>['blocker'];

/** `Task 1 is blocked; task 2 waits on it`, and the command that clears it */
function blockerLines(b: Blocker, tag: string): { why: string; next: string } {
	const task = id(b.id);
	const only = b.waiting.length === 1;
	const waiters = only
		? `task ${id(b.waiting[0])}`
		: plural(b.waiting.length, 'task');
	const waits = b.waiting.length
		? `; ${waiters} ${only ? 'waits' : 'wait'} on it`
		: '';
	const setStatus = (status: string) =>
		`taskgraph set-status --id=${task} --status=${status}${tag}`;
	const is = `Task ${task} is ${b.status ?? 'not ready'}`;
	switch (b.kind) {
		case 'review':
			return {
				why: `Task ${task} is in review${waits}`,
				next: `check it, then ${setStatus('done')}`
			};
		case 'stalled':
			return {
				why: `${is}${waits}`,
				next: `taskgraph show ${task}${tag}, then ${setStatus('pending')}`
			};
		case 'missing':
			return {
				why: `${waiters[0].toUpperCase()}${waiters.slice(1)} ${only ? 'waits' : 'wait'} on task ${task}, which doesn't exist`,
				next: `taskgraph fix-dependencies${tag}`
			};
		case 'cycle':
			return {
				why:
					b.cycle && b.cycle.length > 1
						? `Tasks ${fit(b.cycle.join(', '), 40)} wait on each other`
						: `Task ${task} waits on itself`,
				next: `taskgraph why ${task}${tag}`
			};
		case 'in-progress':
			return {
				why: `Task ${task} is in progress${b.claimedBy ? `, claimed by ${fit(b.claimedBy, 40)}` : ''}${waits}`,
				next: `if nobody is on it, ${setStatus('pending')}`
			};
		default:
			return { why: `${is}${waits}`, next: `taskgraph show ${task}${tag}` };
	}
}

/**
 * Why no task is ready, and the command that changes that
 * @param tagName - The `--tag` the run was given, which the command needs too
 */
export function formatNothingReady(
	why: NothingReady,
	tagName?: string,
	width = 80
): string[] {
	if (why.reason === 'complete') return [];
	const tag = tagName ? ` --tag=${fit(tagName, 40)}` : '';
	const { why: line, next } =
		why.reason === 'empty'
			? {
					why: 'There are no tasks yet',
					next: `${tagName ? '' : 'taskgraph go <prd>, or '}taskgraph add-task --title='<title>' -d '<what>'${tag}`
				}
			: blockerLines(why.blocker, tag);
	return [
		...wrapLine(theme.text(line), width, '  '),
		...wrapLine(theme.muted(`Next: ${next}`), width, '  ')
	];
}

/**
 * How to carry on after an outage; what Claude Code said is printed above it
 * @param rerun - The command that picks the run up again
 */
export function formatOutageNext(
	outage: LoopOutage,
	rerun: string,
	where: { sandbox?: boolean } = {}
): string {
	const next: Record<LoopOutage, string> = {
		'sign-in': where.sandbox
			? // It checks the sandbox's sign-in before it starts
				`run ${rerun} again to sign in`
			: `run claude and sign in with /login, then ${rerun}`,
		account: `sort that out with your Claude account, then ${rerun}`,
		limit: `run ${rerun} again once the limit resets`,
		unavailable: `run ${rerun} again once the Claude API is back`
	};
	return theme.muted(`Next: ${next[outage]}`);
}

/**
 * The stuck tasks a run set to blocked, with how to retry them; none when
 * there are none. `then` when a Next: line comes before it.
 */
export function formatSetAside(
	aside: LoopResult['setAside'] = [],
	width = 80,
	then = false
): string[] {
	if (!aside.length) return [];
	const id = aside.length === 1 ? fit(aside[0].id, 20) : '<id>';
	return [
		chalk.yellow(`Set aside ${plural(aside.length, 'stuck task')} as blocked`),
		...aside.map((t) => {
			const head = `  ${fit(t.id, 20)}  `;
			return theme.text(head) + theme.muted(fit(t.reason, width - head.length));
		}),
		theme.muted(
			`${then ? 'Then' : 'Next'}: taskgraph show ${id}, then taskgraph set-status --id=${id} --status=pending`
		)
	];
}
