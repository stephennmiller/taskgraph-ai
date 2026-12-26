/**
 * @fileoverview Type definitions for the loop module
 */

import type { NothingReady } from '../dependencies/index.js';
import type { LoopTask } from './loop-task.js';
import type { LoopBand, LoopEffort, ModelChoice } from './model-bands.js';

/**
 * Available preset loop prompts
 */
export type LoopPreset =
	| 'default'
	| 'test-coverage'
	| 'linting'
	| 'duplication'
	| 'entropy'
	| 'tdd';

/**
 * Output callbacks for loop execution.
 * These allow the caller (CLI/MCP) to handle presentation while
 * the service stays focused on business logic.
 *
 * Callback modes:
 * - `onIterationStart`, `onIterationEnd`, `onError`, `onStderr`: Called in both verbose and non-verbose modes
 * - `onText`, `onToolUse`: Called only in VERBOSE mode (--verbose flag)
 * - `onOutput`: Called only in NON-VERBOSE mode (default)
 */
export interface LoopOutputCallbacks {
	/** Called at the start of each iteration (both modes) */
	onIterationStart?: (iteration: number, total: number) => void;
	/** Called when Claude outputs text (VERBOSE MODE ONLY) */
	onText?: (text: string) => void;
	/** Called when Claude invokes a tool (VERBOSE MODE ONLY) */
	onToolUse?: (toolName: string) => void;
	/** Called when an error occurs (both modes) */
	onError?: (message: string, severity?: 'warning' | 'error') => void;
	/** Called for stderr output (both modes) */
	onStderr?: (iteration: number, text: string) => void;
	/** Called when non-verbose iteration completes with output (NON-VERBOSE MODE ONLY) */
	onOutput?: (output: string) => void;
	/** Called at the end of each iteration with the result (both modes) */
	onIterationEnd?: (iteration: LoopIteration) => void;
}

/**
 * Configuration options for a loop execution
 */
export interface LoopConfig {
	/** Number of iterations to run */
	iterations: number;
	/** Preset name or custom prompt file path */
	prompt: LoopPreset | string;
	/** Path to the progress file */
	progressFile: string;
	/** Seconds to sleep between iterations */
	sleepSeconds: number;
	/** Tag context to operate on (optional) */
	tag?: string;
	/**
	 * Work on this task or subtask (`3`, `3.2`) instead of the one
	 * `taskgraph next` picks (optional). Check it first with
	 * `LoopDomain.resolveTask`.
	 */
	taskId?: string;
	/** Run Claude in Docker sandbox mode (default: false) */
	sandbox?: boolean;
	/**
	 * Skip the first-use approval for running Claude without permission prompts
	 * outside the sandbox (default: false). Meant for non-interactive runs.
	 */
	trusted?: boolean;
	/**
	 * Show Claude's work in real-time instead of just the result (default: false)
	 *
	 * When true: Output appears as Claude generates it (shows thinking, tool calls)
	 * When false: Output appears only after iteration completes
	 *
	 * Note: NOT compatible with `sandbox=true` (will return error).
	 */
	verbose?: boolean;
	/** Passed to each `claude -p` as `--max-turns` (optional) */
	maxTurns?: number;
	/**
	 * The most the whole run may spend, in US dollars (optional). Each
	 * iteration gets what's left as `--max-budget-usd`, and the run stops
	 * before an iteration once nothing is left.
	 */
	maxBudgetUsd?: number;
	/** `--model` for every iteration, in place of the band's model (optional) */
	model?: string;
	/**
	 * Complexity bands that pick each iteration's model and effort (see
	 * model-bands.ts); none means Claude Code's defaults every time
	 */
	bands?: LoopBand[];
	/** Resume the previous iteration's Claude Code session for the next task when it can (#841); off by default */
	reuseSession?: boolean;
	/**
	 * Resume the previous iteration's session only while its context is
	 * below this many tokens (default DEFAULT_RESUME_MAX_CONTEXT_TOKENS; 0
	 * never resumes)
	 */
	resumeMaxContextTokens?: number;
	/**
	 * Output callbacks for presentation layer (CLI/MCP).
	 * If not provided, the service runs silently (no console output).
	 */
	callbacks?: LoopOutputCallbacks;
}

/**
 * What stopped Claude Code when it wasn't the task: it isn't signed in, the
 * account can't be used (billing, a hold), a usage limit, or the API is down,
 * overloaded or out of reach
 */
export type LoopOutage = 'sign-in' | 'account' | 'limit' | 'unavailable';

/**
 * Result of a single loop iteration
 */
export interface LoopIteration {
	/** Iteration number (1-indexed) */
	iteration: number;
	/** ID of the task worked on (if any) */
	taskId?: string;
	/** Status of this iteration */
	status: 'success' | 'blocked' | 'error' | 'complete';
	/** Optional message describing the result */
	message?: string;
	/** It failed for a reason that isn't the task's, so the run stops; `message` is what Claude said (#1280) */
	outage?: LoopOutage;
	/** Duration of this iteration in milliseconds */
	duration?: number;
	/** What Claude Code reported spending, in US dollars */
	costUsd?: number;
	/** Agentic turns Claude Code took */
	turns?: number;
	/**
	 * Claude Code was stopped by loop's timeout, or killed or crashed after it
	 * started, before it reported a cost. With --max-budget-usd, costUsd is
	 * then the budget the iteration was given, the most it could have spent.
	 */
	costUnknown?: boolean;
	/** Complexity score of the task the iteration started on, when it had one */
	complexity?: number;
	/** `--model` the iteration ran with, when one was picked */
	model?: string;
	/** `--effort` the iteration ran with, when one was picked */
	effort?: LoopEffort;
	/** With reuseSession: whether the iteration resumed the previous one's Claude Code session or started a new one */
	session?: 'resumed' | 'fresh';
	/** Claude Code's session ID, from its result event */
	sessionId?: string;
	/** Tokens in the session's context at its last API call */
	contextTokens?: number;
}

/**
 * Overall result of a loop execution
 */
export interface LoopResult {
	/** Array of iteration results */
	iterations: LoopIteration[];
	/** Total number of iterations executed */
	totalIterations: number;
	/** Number of tasks completed successfully */
	tasksCompleted: number;
	/** Final status of the loop */
	finalStatus:
		| 'all_complete'
		| 'max_iterations'
		| 'budget_reached'
		| 'blocked'
		/** No task is ready, and not all are finished; `nothingReady` says why */
		| 'nothing_ready'
		| 'error';
	/** With `nothing_ready`, or `error` when the last iteration failed too: what the open tasks wait on (#1281) */
	nothingReady?: NothingReady;
	/** With `error`: what stopped Claude Code, when it wasn't the task (#1280) */
	outage?: LoopOutage;
	/** Sum of the iterations' costUsd, when any reported one */
	totalCostUsd?: number;
	/** An iteration's cost is unknown and not in totalCostUsd, so the run spent at least that */
	costPartial?: boolean;
	/** Sum of the iterations' turns, when any reported them */
	totalTurns?: number;
	/** Sum of the iterations' durations in milliseconds, when any reported one */
	totalDurationMs?: number;
	/** Error message when finalStatus is 'error' (optional) */
	errorMessage?: string;
	/** Stuck tasks the run set to blocked so it could keep going */
	setAside?: SetAsideTask[];
}

/** A task the run set to blocked because it was stuck, and why (#997) */
export interface SetAsideTask {
	id: string;
	/** The note added to the task */
	reason: string;
}

/** A task a dry run says the loop would work, and what it would run at */
export type LoopPlanTask = LoopTask & ModelChoice;

/** What `loop --dry-run` shows: a run's work, without running it */
export interface LoopPlan {
	/** Preset name or custom prompt path */
	prompt: string;
	iterations: number;
	/** The tag the run works in */
	tag: string;
	/**
	 * The tasks in the order the run would work them, if each session
	 * finishes its task; empty for a prompt that picks its own work
	 */
	tasks: LoopPlanTask[];
	/** The prompt picks its own work (`linting`, a custom file without `--id`), not TaskGraph tasks */
	picksOwnWork: boolean;
	/** `--model`, which an iteration without a task runs at */
	model?: string;
	/** `loop.smokeCommand`, which `set-status done` runs inside the loop */
	smokeCommand?: string;
}
