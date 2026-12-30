/**
 * @fileoverview Which claims still hold: whose session this process belongs
 * to, whether the process behind a claim is alive, and whether a claim keeps
 * a task from the session asking (#1286). See claim.ts for what a claim
 * records.
 *
 * Claude Code sets CLAUDE_CODE_SESSION_ID and CLAUDE_PID for Bash commands
 * and hooks. An MCP server only gets the session ID it was started with,
 * which /clear outdates, so a claim made there records no process.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import {
	LOOP_CHILD_ENV,
	PARALLEL_WORKER_ENV
} from '../../../common/constants/auto-update.js';
import type { Subtask, Task } from '../../../common/types/index.js';
import { sessionIdFrom, userName, withoutClaim } from './claim.js';

type Metadata = Record<string, unknown> | undefined;

/** The agent session a command runs in */
export interface ClaimSession {
	id: string;
	/** `<pid>@<host hash>` of its Claude Code; unset when that isn't known */
	process?: string;
	/** Started by `loop`, which picks its task: other claims never hide it */
	inLoop: boolean;
}

/** A hash, since tasks.json is often committed and a host name says whose it is */
const hostKey = () =>
	createHash('sha256').update(os.hostname()).digest('hex').slice(0, 12);

const isPid = (pid: unknown): pid is number =>
	Number.isInteger(pid) && (pid as number) > 0;

const claudePid = (env: NodeJS.ProcessEnv): number | undefined => {
	const pid = Number(env.CLAUDE_PID);
	return env.TASKGRAPH_MCP !== 'true' && isPid(pid) ? pid : undefined;
};

/** The session this process runs in; undefined at a plain terminal */
export function currentSession(
	env: NodeJS.ProcessEnv = process.env
): ClaimSession | undefined {
	const id = sessionIdFrom(env);
	if (!id) return undefined;
	const pid = claudePid(env);
	return {
		id,
		...(pid && { process: `${pid}@${hostKey()}` }),
		inLoop: env[LOOP_CHILD_ENV] === '1' || env[PARALLEL_WORKER_ENV] === '1'
	};
}

/** A pid that exists on this host (EPERM: alive, just not ours to signal) */
function isAlive(pid: unknown): boolean {
	if (!isPid(pid)) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== 'ESRCH';
	}
}

/** Clock rounding and small clock changes never make a live session look new */
const START_SLACK_MS = 60_000;

/** When a process started, in clock ticks since boot (Linux) */
const startTicks = (pid: number | 'self'): number => {
	const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
	// Field 22, counted after the command name, which may hold spaces
	return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
};

/**
 * Whether `pid` can't be what made a claim at `claimedAt`, because it started
 * later: the number was reused after a reboot, a container restart or, on
 * Linux, at any time
 */
function reusedSince(pid: number, claimedAt: unknown): boolean {
	const claimed = Date.parse(String(claimedAt));
	if (Number.isNaN(claimed)) return false;
	const latest = claimed + START_SLACK_MS;
	if (Date.now() - os.uptime() * 1000 > latest) return true;
	if (process.platform !== 'linux') return false;
	try {
		// Against this process, whose start is known: a container's uptime may
		// not count from the same boot as /proc/<pid>/stat. 100 ticks a second.
		// Not process.uptime(), which stops while a laptop sleeps: an MCP server
		// or loop left running would then see every process as started later.
		const later = (startTicks(pid) - startTicks('self')) * 10;
		return performance.timeOrigin + later > latest;
	} catch {
		return false;
	}
}

/**
 * Whether the process behind a claim runs. `unknown` when the claim names
 * none (made over MCP, at a terminal or by an older version), when it ran on
 * another host, or when this process can't see its own Claude Code (a
 * sandboxed command), so not other sessions' either.
 */
function claimState(metadata: Metadata): 'live' | 'dead' | 'unknown' {
	const pid = metadata?.claimPid;
	if (isPid(pid)) {
		if (metadata?.claimHost !== os.hostname()) return 'unknown';
		// The worker it spawned can outlive a killed run (#1051)
		return isAlive(pid) || isAlive(metadata?.claimWorkerPid) ? 'live' : 'dead';
	}
	const [, sessionPid, host] =
		/^(\d+)@(\w+)$/.exec(String(metadata?.claimSession)) ?? [];
	if (!sessionPid || host !== hostKey()) return 'unknown';
	const own = claudePid(process.env);
	if (own && !isAlive(own)) return 'unknown';
	const holder = Number(sessionPid);
	return isAlive(holder) && !reusedSince(holder, metadata?.claimedAt)
		? 'live'
		: 'dead';
}

/**
 * Whether what held a claim is gone: the parallel run and its worker, or the
 * Claude Code session. A claim that names no process, or one on another
 * host, is never stale.
 */
export function isStaleClaim(metadata: Metadata): boolean {
	return claimState(metadata) === 'dead';
}

/**
 * Put `session`'s process on its own in-progress claims whose Claude Code is
 * gone: a resumed session (`claude --resume`) keeps its ID in a new process,
 * and its claims would otherwise look like a dead session's to take over
 * @returns The changed tasks, or null when there are none to renew
 */
export function renewClaimsIn(
	tasks: Task[],
	session: ClaimSession | undefined
): Task[] | null {
	if (!session?.process) return null;
	const claimedAt = new Date().toISOString();
	let changed = false;
	const renew = <T extends Task | Subtask>(item: T): T => {
		const { metadata } = item;
		if (
			item.status !== 'in-progress' ||
			metadata?.claimedBy !== session.id ||
			isPid(metadata.claimPid) ||
			!isStaleClaim(metadata)
		) {
			return item;
		}
		changed = true;
		return {
			...item,
			metadata: { ...metadata, claimedAt, claimSession: session.process }
		};
	};
	const renewed = tasks.map((task) => {
		const own = renew(task);
		return own.subtasks?.length
			? { ...own, subtasks: own.subtasks.map(renew) }
			: own;
	});
	return changed ? renewed : null;
}

/** Made by this session, or before a /clear in the same Claude Code */
function isOwnClaim(metadata: Metadata, session: ClaimSession): boolean {
	return (
		!isPid(metadata?.claimPid) &&
		(metadata?.claimedBy === session.id ||
			(session.process !== undefined &&
				metadata?.claimSession === session.process))
	);
}

/**
 * Whether another session or a parallel run holds this for certain: it isn't
 * this session's, and its process is alive. False without a session (a
 * person sees every task) and inside a loop, which chose the task.
 */
export function heldByOtherSession(
	metadata: Metadata,
	session: ClaimSession | undefined
): boolean {
	return (
		session !== undefined &&
		!session.inLoop &&
		typeof metadata?.claimedBy === 'string' &&
		!isOwnClaim(metadata, session) &&
		claimState(metadata) === 'live'
	);
}

/** heldByOtherSession for a subtask: its own claim first, else its parent's */
export function subtaskHeldByOther(
	parent: Metadata,
	subtask: Metadata,
	session: ClaimSession | undefined
): boolean {
	if (heldByOtherSession(subtask, session)) return true;
	const own =
		typeof subtask?.claimedBy === 'string' &&
		session !== undefined &&
		isOwnClaim(subtask, session);
	return !own && heldByOtherSession(parent, session);
}

/**
 * Whether `next` and claims pass over an item: held by a claim that isn't
 * stale, of someone other than `claimant` or of another live process (a
 * parallel run in another terminal, same user name). A claim set-status
 * recorded counts only while its session is known to be alive, and only for
 * another known session, so it never hides work someone left.
 */
export function heldByOther(metadata: Metadata, claimant: string): boolean {
	const owner = metadata?.claimedBy;
	if (typeof owner !== 'string' || isStaleClaim(metadata)) return false;
	const pid = metadata?.claimPid;
	if (isPid(pid)) return owner !== claimant || pid !== process.pid;
	if (owner === claimant) return false;
	const session = currentSession();
	if (metadata?.claimVia === 'set-status') {
		return (
			session?.process !== undefined && heldByOtherSession(metadata, session)
		);
	}
	return !(session && isOwnClaim(metadata, session));
}

/** Who holds a task that set-status in-progress left with them */
export interface ClaimHolder {
	claimedBy: string;
	claimedAt?: string;
}

/**
 * Record that `session` started an item with `set-status in-progress`, or
 * name who holds it. Only a session whose process is known is recorded: a
 * claim nobody could tell is dead would hide the task for good.
 *
 * @param started - It was in-progress already, so an existing claim may hold
 * @param force - Take it over whoever holds it
 * @returns The item (the same object when nothing changes), or its holder
 */
export function claimOnStart<
	T extends { metadata?: Record<string, unknown>; updatedAt?: string }
>(
	item: T,
	options: { session?: ClaimSession; started: boolean; force?: boolean }
): { item: T; heldBy?: ClaimHolder } {
	const { session, started, force } = options;
	const { metadata } = item;
	const owner = metadata?.claimedBy;
	if (started && !force && typeof owner === 'string') {
		if (!session) return { item };
		const state = claimState(metadata);
		if (isOwnClaim(metadata, session)) {
			if (!session.process || metadata?.claimSession === session.process) {
				return { item };
			}
		} else if (
			state === 'live' ||
			// `next --claim` holds until it is known to be dead
			(state === 'unknown' && metadata?.claimVia !== 'set-status')
		) {
			// A loop's session works on the task its run claimed, and the same
			// person's claim from a terminal is no one else's
			if (session.inLoop || (owner === userName() && state === 'unknown')) {
				return { item };
			}
			const { claimedAt } = metadata ?? {};
			return {
				item,
				heldBy: {
					claimedBy: owner,
					...(typeof claimedAt === 'string' && { claimedAt })
				}
			};
		}
	}
	const rest = withoutClaim(metadata);
	if (!session?.process) {
		// Nobody to record: only a forced takeover drops the claim
		if (!force || rest === metadata) return { item };
		const { metadata: _claim, ...bare } = item;
		return { item: (rest ? { ...bare, metadata: rest } : bare) as T };
	}
	return {
		item: {
			...item,
			metadata: {
				...rest,
				claimedBy: session.id,
				claimedAt: new Date().toISOString(),
				claimSession: session.process,
				claimVia: 'set-status'
			}
		}
	};
}
