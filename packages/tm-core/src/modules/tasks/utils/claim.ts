/**
 * @fileoverview Claims: pick the next task and start it in one write, so two
 * sessions working the same tasks never get the same one.
 *
 * A claim sets the task (or subtask) `in-progress` and records who took it
 * and when in its metadata, under `claimedBy` and `claimedAt`. A Claude Code session's claim records its process as `claimSession`, and
 * `claimVia: "set-status"` when `set-status in-progress` made it.
 * `loop --parallel`, removed since, recorded its process as `claimPid` and
 * `claimHost` and its worker's as `claimWorkerPid`; those are still read, so
 * a task such a run left is picked up again.
 * claim-session.ts says which claims still hold.
 * A move that gives the work up (pending, blocked, deferred) clears them;
 * done, review and cancelled keep who and when as a record of who did it.
 */

import os from 'node:os';
import type { Task, TaskStatus } from '../../../common/types/index.js';

/** Who claimed a task and when */
export interface TaskClaim {
	/** The claimed task, or the subtask with a dotted ID such as `5.2` */
	task: Task;
	claimedBy: string;
	claimedAt: string;
}

const HOLDER_KEYS = [
	'claimPid',
	'claimHost',
	'claimWorkerPid',
	'claimSession'
] as const;
export const CLAIM_KEYS = [
	'claimedBy',
	'claimedAt',
	'claimVia',
	...HOLDER_KEYS
] as const;

/** The agent session's ID, from TASKGRAPH_SESSION_ID or Claude Code's own */
export function sessionIdFrom(env: NodeJS.ProcessEnv): string | undefined {
	return [env.TASKGRAPH_SESSION_ID, env.CLAUDE_CODE_SESSION_ID]
		.find((value) => value?.trim())
		?.trim();
}

export function userName(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = [env.USER, env.USERNAME].find((value) => value?.trim());
	if (fromEnv) return fromEnv.trim();
	try {
		return os.userInfo().username || 'unknown';
	} catch {
		return 'unknown';
	}
}

/**
 * The name a claim is recorded under: the session ID when one is set
 * (TASKGRAPH_SESSION_ID, or Claude Code's CLAUDE_CODE_SESSION_ID), otherwise
 * the user name.
 */
export function resolveClaimant(env: NodeJS.ProcessEnv = process.env): string {
	return sessionIdFrom(env) ?? userName(env);
}

/**
 * Metadata without a claim. Returns the same object when there is no claim,
 * and undefined when the claim was all it held.
 */
export function withoutClaim(
	metadata: Record<string, unknown> | undefined,
	keys: readonly string[] = CLAIM_KEYS
): Record<string, unknown> | undefined {
	if (!metadata || !keys.some((key) => key in metadata)) {
		return metadata;
	}
	const rest = { ...metadata };
	for (const key of keys) delete rest[key];
	return Object.keys(rest).length > 0 ? rest : undefined;
}

/** Copy of `item` with its metadata replaced; no `metadata` key when empty */
function withMetadata<T extends { metadata?: Record<string, unknown> }>(
	item: T,
	metadata: Record<string, unknown> | undefined
): T {
	const { metadata: _old, ...rest } = item;
	return (metadata ? { ...rest, metadata } : rest) as T;
}

const GIVEN_UP: ReadonlySet<TaskStatus> = new Set([
	'pending',
	'blocked',
	'deferred'
]);

/**
 * Pending, blocked or deferred means nobody is working on it: drop the
 * claim. Any other change drops the holding process, which held only the
 * claimed in-progress run: else a task reopened from review would look
 * like a dead run's to take over (#1044)
 */
export function releaseClaimIfGivenUp<
	T extends { metadata?: Record<string, unknown> }
>(item: T, status: TaskStatus): T {
	const metadata = withoutClaim(
		item.metadata,
		GIVEN_UP.has(status) ? CLAIM_KEYS : HOLDER_KEYS
	);
	return metadata === item.metadata ? item : withMetadata(item, metadata);
}

/** Which tasks a claim may pick */
export interface ClaimNextOptions {
	/** Never these top-level task IDs, nor their subtasks (taken on GitHub, #1228) */
	except?: ReadonlySet<string>;
	/** The claiming session's process (ClaimSession.process), when known */
	session?: string;
}
