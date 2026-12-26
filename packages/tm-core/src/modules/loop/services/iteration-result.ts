/**
 * @fileoverview What one loop iteration came to: Claude's completion marker,
 * its exit code, and the cost and turns it reported
 */

import type { LoopIteration, LoopResult } from '../types.js';
import { claudeFailure } from './claude-failure.js';
import { CLAUDE_MISSING, DOCKER_MISSING } from './iteration-limits.js';
import { BUDGET_CAP_HIT, type ClaudeRunResult } from './stream-events.js';

/** A marker counts only alone on the last non-empty line, so quoting it in a sentence doesn't stop the loop */
const SIGNAL_LINE = /^<loop-(complete|blocked)>([^<]*)<\/loop-\1>$/i;

/** `complete` or `blocked` from a marker alone on the reply's last line, else success or an exit-code error */
export function parseCompletion(
	output: string,
	exitCode: number
): { status: LoopIteration['status']; message?: string } {
	const lastLine = output.trimEnd().split('\n').pop()?.trim() ?? '';
	const signal = lastLine.match(SIGNAL_LINE);
	if (signal) {
		const status =
			signal[1].toLowerCase() === 'complete' ? 'complete' : 'blocked';
		return { status, message: signal[2].trim() };
	}

	if (exitCode !== 0)
		return { status: 'error', message: `Exit code ${exitCode}` };
	return { status: 'success' };
}

/** The reply without the marker on its last line: the summary says why the loop stopped */
export function withoutMarker(reply: string): string {
	const lines = reply.trimEnd().split('\n');
	return SIGNAL_LINE.test(lines.at(-1)?.trim() ?? '')
		? lines.slice(0, -1).join('\n').trimEnd()
		: reply;
}

/**
 * The iteration's result from the reply, the exit code and the cost Claude
 * Code reported. `started`: Claude Code printed a stream-json event. `stray`:
 * what it printed besides events, for a run that failed.
 */
export function completeIteration(
	iterationNum: number,
	startTime: number,
	reply: string,
	exitCode: number,
	run: ClaudeRunResult | undefined,
	started = false,
	stray = ''
): LoopIteration {
	const parsed = parseCompletion(reply, exitCode);
	// A marker is Claude's own word on how the session went
	const failure =
		parsed.status === 'error' || (run?.failed && parsed.status === 'success')
			? claudeFailure(run, stray)
			: {};
	const status = failure.outage ? 'error' : parsed.status;
	return {
		iteration: iterationNum,
		status,
		duration: Date.now() - startTime,
		message:
			status !== 'error'
				? parsed.message
				: // A cap or an outage says more than the exit code
					failure.outage || run?.capHit
					? failure.text
					: [parsed.message, failure.text].filter(Boolean).join(': '),
		...(failure.outage ? { outage: failure.outage } : {}),
		...(run?.costUsd !== undefined ? { costUsd: run.costUsd } : {}),
		...(run?.turns !== undefined ? { turns: run.turns } : {}),
		...(run?.sessionId ? { sessionId: run.sessionId } : {}),
		...(run?.contextTokens !== undefined
			? { contextTokens: run.contextTokens }
			: {}),
		// Died mid-run (a crash, or docker's 137 for a killed container) (#855)
		...(!run && exitCode !== 0 && started ? { costUnknown: true } : {})
	};
}

export type RunSpend = Pick<LoopIteration, 'costUsd' | 'turns' | 'costUnknown'>;

/** Whether Claude Code ran far enough to spend anything: it reported a cost, or died after it started */
export const claudeRan = (spend: Pick<RunSpend, 'costUsd' | 'costUnknown'>) =>
	spend.costUsd !== undefined || !!spend.costUnknown;

/** For a run loop stopped or that died: the cost and turns Claude Code reported, or `costUnknown` (#855) */
export function runSpend(run: ClaudeRunResult | undefined): RunSpend {
	return {
		...(run?.costUsd !== undefined
			? { costUsd: run.costUsd }
			: { costUnknown: true }),
		...(run?.turns !== undefined ? { turns: run.turns } : {})
	};
}

/** What went wrong starting `claude` or `docker`, in plain words */
export function formatCommandError(
	error: NodeJS.ErrnoException,
	command: string,
	sandbox: boolean
): string {
	if (error.code === 'ENOENT') {
		return sandbox ? DOCKER_MISSING : CLAUDE_MISSING;
	}

	if (error.code === 'EACCES') {
		return `Permission denied executing '${command}'`;
	}

	return `Failed to execute '${command}': ${error.message}`;
}

/** `spent` once Claude ran: what it reported, or that it reported no cost */
export function createErrorIteration(
	iterationNum: number,
	startTime: number,
	message: string,
	spent?: RunSpend
): LoopIteration {
	return {
		iteration: iterationNum,
		status: 'error',
		duration: Date.now() - startTime,
		message,
		...spent
	};
}

/** The run's result, with its cost and turns summed over the iterations */
export function loopResult(
	iterations: LoopIteration[],
	tasksCompleted: number,
	finalStatus: LoopResult['finalStatus'],
	errorMessage?: string
): LoopResult {
	// Ran out right after a failed iteration: the run failed (#861), unless Claude stopped at the budget itself
	const last = iterations.at(-1);
	if (
		(finalStatus === 'max_iterations' || finalStatus === 'budget_reached') &&
		last?.status === 'error' &&
		last.message !== BUDGET_CAP_HIT
	) {
		finalStatus = 'error';
		errorMessage = last.message;
	}
	const sum = (key: 'costUsd' | 'turns' | 'duration') =>
		iterations.some((it) => it[key] !== undefined)
			? iterations.reduce((total, it) => total + (it[key] ?? 0), 0)
			: undefined;
	const totalCostUsd = sum('costUsd');
	const totalTurns = sum('turns');
	const totalDurationMs = sum('duration');
	// Not in the total: an iteration that died before reporting, with no budget to count
	const costPartial = iterations.some(
		(it) => it.costUnknown && it.costUsd === undefined
	);
	return {
		iterations,
		totalIterations: iterations.length,
		tasksCompleted,
		finalStatus,
		...(last?.outage ? { outage: last.outage } : {}),
		...(errorMessage ? { errorMessage } : {}),
		...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
		...(totalTurns !== undefined ? { totalTurns } : {}),
		...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
		...(costPartial ? { costPartial } : {})
	};
}
