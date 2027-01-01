/**
 * @fileoverview Loop Domain Facade
 * Public API for loop operations following the pattern of other domains
 */

import path from 'node:path';
import { LOOP_CHILD_ENV } from '../../common/constants/auto-update.js';
import { getLogger } from '../../common/logger/index.js';
import { getHeadCommit } from '../../common/utils/git-utils.js';
import type { ConfigManager } from '../config/managers/config-manager.js';
import type { TasksDomain } from '../tasks/tasks-domain.js';
import { smokeCommandFor } from '../tasks/utils/smoke-gate.js';
import { normalizeTaskId } from '../tasks/validation/task-id.js';
import {
	assertTaskPreset,
	defaultIterations,
	isTaskPreset,
	LoopError,
	type LoopTask
} from './loop-task.js';
import {
	instructionsHash,
	isLoopTrusted,
	isProgressApproved,
	isPromptApproved,
	keepLoopTrust,
	trustLoop
} from './loop-trust.js';
import { DEFAULT_PROGRESS_FILE } from './loop-trust-run-files.js';
import {
	type LoopBand,
	pickModelEffort,
	resolveLoopBands
} from './model-bands.js';
import { preflightContainer } from './parallel/container-workers.js';
import { filesToReview } from './parallel/files-to-review.js';
import { tasksLeftInReview } from './parallel/left-in-review.js';
import { ParallelLoopRunner } from './parallel/parallel-runner.js';
import { resolveConflict } from './parallel/resolve-conflict.js';
import { TaskWorktrees } from './parallel/task-worktrees.js';
import type {
	ParallelLoopOptions,
	ParallelLoopResult
} from './parallel/types.js';
import { undoResolve } from './parallel/undo-resolve.js';
import { runMergingWaves } from './parallel/wave-merge.js';
import {
	isPreset as checkIsPreset,
	getPreset,
	PRESET_NAMES
} from './presets/index.js';
import { loopResult } from './services/iteration-result.js';
import { LoopService } from './services/loop.service.js';
import { attachesProgress } from './services/loop-prompt.js';
import { resolveResumeLimit } from './session-resume.js';
import { taskStatuses } from './task-progress.js';
import type {
	LoopConfig,
	LoopPlan,
	LoopPlanTask,
	LoopPreset,
	LoopResult
} from './types.js';

/** A task ID (`3`) or a subtask ID (`3.2`): no spaces, at most one dot */
const TASK_ID_PATTERN = /^[^.\s]+(\.[^.\s]+)?$/;

/** What says which prompt and progress file a serial run sends Claude */
type LoopRunInputs = 'prompt' | 'progressFile';

/** Set a stuck task to blocked, with a note saying why */
async function blockTask(
	tasks: TasksDomain,
	id: string,
	note: string,
	tag?: string
): Promise<void> {
	// Note first: a failed note write leaves the task unblocked, not blocked with no reason
	await tasks.addNote(id, note, { tag });
	await tasks.updateStatus(id, 'blocked', tag);
}

/**
 * Loop Domain - Unified API for loop operations
 * Coordinates LoopService with lazy instantiation
 */
export class LoopDomain {
	private readonly logger = getLogger('LoopDomain');
	private loopService: LoopService | null = null;
	private readonly projectRoot: string;

	/**
	 * @param flushProgress Sends the status changes a run queued to GitHub
	 *   (`github.progress: "github"`, #1228); called when a run ends
	 */
	constructor(
		private readonly configManager: ConfigManager,
		private readonly tasks?: TasksDomain,
		private readonly flushProgress?: (tag?: string) => Promise<void>
	) {
		this.projectRoot = configManager.getProjectRoot();
	}

	// ========== Sandbox Auth Operations ==========

	/**
	 * Check if Docker sandbox auth is ready
	 * @returns Object with ready status and optional error message
	 */
	checkSandboxAuth(): { ready: boolean; error?: string } {
		const service = new LoopService({ projectRoot: this.projectRoot });
		return service.checkSandboxAuth();
	}

	/**
	 * Run Docker sandbox session for user authentication
	 * Blocks until user completes auth
	 * @returns Object with success status and optional error message
	 */
	runInteractiveAuth(): { success: boolean; error?: string } {
		const service = new LoopService({ projectRoot: this.projectRoot });
		return service.runInteractiveAuth();
	}

	// ========== Trust ==========

	/**
	 * Whether the user has approved unprompted runs in this project
	 * @param run - A serial run's prompt and progress file: a custom prompt
	 *   file, and the progress file when the prompt attaches it, must be as
	 *   they were approved too
	 */
	isTrusted(run: Pick<Partial<LoopConfig>, LoopRunInputs> = {}): boolean {
		const { prompt = 'default', progressFile } = run;
		return (
			isLoopTrusted(this.projectRoot) &&
			isPromptApproved(this.projectRoot, { prompt, progressFile }) &&
			(!attachesProgress(prompt) ||
				isProgressApproved(
					this.projectRoot,
					progressFile ?? DEFAULT_PROGRESS_FILE
				))
		);
	}

	/** Remember the user's approval for this project, the run's files included */
	trust(run?: Pick<Partial<LoopConfig>, LoopRunInputs>): void {
		trustLoop(this.projectRoot, undefined, run);
	}

	// ========== Loop Operations ==========

	/**
	 * Run a loop with the given configuration
	 * Creates a new LoopService instance and runs it
	 * @param config - Partial loop configuration (defaults will be applied)
	 * @returns Promise resolving to the loop result
	 * @throws Error if a loop is already running
	 */
	async run(config: Partial<LoopConfig>): Promise<LoopResult> {
		if (!config.sandbox && !config.trusted && !this.isTrusted(config)) {
			throw new Error(
				'loop runs Claude with permission prompts off in this project. Approve it first, or pass --trust (or use --sandbox).'
			);
		}

		// Prevent orphaning a previous running LoopService
		if (this.loopService?.isRunning) {
			try {
				this.loopService.stop();
			} catch (error) {
				// Log but don't block - stopping previous service is best-effort cleanup
				this.logger.warn('Failed to stop previous loop service:', error);
			}
		}

		// The tag the sessions work in, so the prompt names it in the commit marker
		const fullConfig = this.buildConfig({
			...config,
			tag: config.tag || this.configManager.getActiveTag()
		});
		const tasks = this.tasks;
		this.loopService = new LoopService({
			projectRoot: this.projectRoot,
			findReadyTask: tasks
				? async (tag) => {
						const task = await tasks.getNext(tag);
						return task ? String(task.id) : undefined;
					}
				: undefined,
			whyNothingReady: tasks
				? (tag) => tasks.whyNothingReady({ tag })
				: undefined,
			taskStatuses: tasks
				? async (tag) => taskStatuses((await tasks.list({ tag })).tasks)
				: undefined,
			headCommit: () => getHeadCommit(this.projectRoot),
			taskComplexity: tasks
				? async (id, tag) => (await tasks.get(id, tag)).task?.complexity
				: undefined,
			blockTask: tasks
				? (id, note, tag) => blockTask(tasks, id, note, tag)
				: undefined,
			recordSpend: tasks?.addSpend,
			// `git status` starts a filter the repository's git config names, on
			// the host, and a sandboxed session can write that config: never
			// for a sandboxed run, approved or not (#1129, #1133)
			uncommittedFiles: fullConfig.sandbox
				? undefined
				: () =>
						new TaskWorktrees(this.projectRoot).changedFiles(
							fullConfig.progressFile
						)
		});
		try {
			return await this.loopService.run(fullConfig);
		} finally {
			await this.flush(fullConfig.tag);
		}
	}

	/** flushProgress; a failure leaves the changes queued for `github push` */
	private async flush(tag?: string): Promise<void> {
		await this.flushProgress?.(tag).catch((error) =>
			this.logger.warn(
				'Task statuses saved locally; they reach GitHub on the next `taskgraph issues push`:',
				error
			)
		);
	}

	/**
	 * Check a `--id` before the loop starts: the preset must work on tasks
	 * and the task or subtask must exist.
	 * @returns The task's ID and title, for the CLI to show
	 * @throws LoopError (with a hint) for a preset that ignores tasks or an
	 *   ID that isn't in the tag
	 */
	async resolveTask(
		taskId: string,
		options: { prompt?: string; tag?: string } = {}
	): Promise<LoopTask> {
		assertTaskPreset(options.prompt ?? 'default');
		const id = normalizeTaskId(taskId);
		// One task ID, or one dot for a subtask: the ID goes into Claude's
		// prompt, so `3.2.9` or `3 and also 4` must not reach it
		const found =
			TASK_ID_PATTERN.test(id) && this.tasks
				? await this.tasks.get(id, options.tag)
				: null;
		// tasks.get falls back to the parent when it has no subtasks list
		if (!found?.task || (id.includes('.') && !found.isSubtask)) {
			throw new LoopError(
				`Task "${id}" doesn't exist${options.tag ? ` in tag '${options.tag}'` : ''}`,
				'Run `taskgraph list` to see task IDs'
			);
		}
		return { id, title: found.task.title };
	}

	/**
	 * The result of a run of this prompt with no pinned task that has nothing
	 * to do: it is a task preset, and no task in the tag is ready. Undefined
	 * when one is. `run` starts no iteration then (#1160, #1281); the CLI asks
	 * first so it prints the reason and no approval question.
	 */
	async nothingToRun(
		prompt: string,
		tag?: string
	): Promise<LoopResult | undefined> {
		if (!this.tasks || !isTaskPreset(prompt)) return undefined;
		const why = await this.tasks.whyNothingReady({
			tag: tag || this.configManager.getActiveTag()
		});
		if (!why) return undefined;
		return why.reason === 'complete'
			? loopResult([], 0, 'all_complete')
			: { ...loopResult([], 0, 'nothing_ready'), nothingReady: why };
	}

	/**
	 * What a run would do, without starting Claude Code or writing anything
	 * (`loop --dry-run`): the tasks it would work, in `taskgraph next` order
	 * with each one done as it's picked, each at the model and effort its
	 * complexity picks. Pass the iteration count resolveIterations gave.
	 * @throws LoopError (with a hint) for a bad `--id`, `loop.bands` or
	 *   `loop.smokeCommand`
	 */
	async plan(options: {
		prompt: string;
		iterations: number;
		taskId?: string;
		tag?: string;
		model?: string;
	}): Promise<LoopPlan> {
		const { prompt, iterations, taskId, model } = options;
		const tag = options.tag || this.configManager.getActiveTag();
		const bands = this.loopBands();
		// Read as the run's own `set-status done` would read it
		const smokeCommand = smokeCommandFor(this.loopSettings(), {
			[LOOP_CHILD_ENV]: '1'
		});
		const tasks = this.tasks;
		const picksOwnWork = taskId === undefined && !isTaskPreset(prompt);
		const picks: LoopTask[] =
			!tasks || picksOwnWork
				? []
				: taskId !== undefined
					? [await this.resolveTask(taskId, { prompt, tag })]
					: (await tasks.getNextSequence(iterations, { tag })).map((t) => ({
							id: String(t.id),
							title: t.title
						}));
		const planned = await Promise.all(
			picks.map(async (task): Promise<LoopPlanTask> => {
				// The score the run's own chooseModel reads
				const score = bands.length
					? (await tasks?.get(task.id, tag).catch(() => undefined))?.task
							?.complexity
					: undefined;
				return { ...task, ...pickModelEffort(score, bands, model) };
			})
		);
		return {
			prompt,
			iterations,
			tag,
			tasks: planned,
			picksOwnWork,
			...(model ? { model } : {}),
			...(smokeCommand ? { smokeCommand } : {})
		};
	}

	/**
	 * Run up to `parallel` ready tasks (wave 1) side by side, each claimed,
	 * in its own worktree on `taskgraph/task-<id>`, with one Claude Code
	 * process per task. Merges nothing, unless `options.merge` chains waves
	 * (see runMergingWaves). Abort with `options.signal`.
	 * @throws ParallelLoopError (with a hint) for a bad count, a dirty tree,
	 *   or a project that isn't a git repository
	 */
	async runParallel(options: ParallelLoopOptions): Promise<ParallelLoopResult> {
		if (!options.trusted && !this.isTrusted()) {
			throw new Error(
				'loop runs Claude with permission prompts off in this project. Approve it first, or pass --trust.'
			);
		}
		if (!this.tasks) {
			throw new Error('loop --parallel needs the tasks domain');
		}
		const approved = isLoopTrusted(this.projectRoot);
		// Work a container did never carries the approval over to new instructions
		const instructions = options.container
			? instructionsHash(this.projectRoot)
			: undefined;
		const keepTrust = () =>
			!approved || keepLoopTrust(this.projectRoot, undefined, { instructions });
		const tasks = this.tasks;
		const runner = new ParallelLoopRunner(
			this.projectRoot,
			tasks,
			() => this.configManager.getActiveTag(),
			this.loopBands()
		);
		try {
			if (!options.merge) return await runner.run(options);
			const git = new TaskWorktrees(this.projectRoot, !options.container);
			return await runMergingWaves(options, {
				runWave: (o) => runner.run(o),
				merge: (branch) => git.merge(branch, !options.container),
				filesToReview: options.container
					? (branch) =>
							filesToReview(this.projectRoot, branch).catch((error) => {
								this.logger.warn(`Couldn't check ${branch}'s files:`, error);
								return [];
							})
					: undefined,
				// A --container task's work comes back as a branch, with no local worktree to resolve in
				resolve: async (task, budgetUsd) => {
					if (options.container) return { ok: false, costUsd: 0 };
					const commit = await git.head();
					const tip = await git.tip(task.branch);
					const started = Date.now();
					const resolved = await resolveConflict({
						projectRoot: this.projectRoot,
						worktree: task.worktree,
						branch: task.branch,
						commit,
						command: options.command,
						maxBudgetUsd: budgetUsd,
						model: options.model,
						signal: options.signal
					});
					// The resolve is work on this task: its spend goes on it, not as a loop iteration
					await tasks
						.addSpend(
							task.id,
							{
								usd: resolved.costUsd,
								durationMs: Date.now() - started,
								iterations: 0
							},
							options.tag
						)
						.catch((error) =>
							this.logger.warn(
								`Couldn't add task ${task.id}'s conflict resolve spend to it:`,
								error
							)
						);
					if (resolved.failure && tip) {
						await undoResolve(task.worktree, task.branch, tip);
					}
					const { uncommitted } = await git.work(
						task.worktree,
						task.branch,
						commit
					);
					return { ...resolved, uncommitted };
				},
				remove: (worktree, branch) => git.remove(worktree, branch, true),
				markDone: (id) => tasks.updateStatus(id, 'done', options.tag),
				setAside: async (id, worktree, branch) => {
					const kept = await git.setAside(worktree, branch);
					if (kept) await tasks.updateStatus(id, 'pending', options.tag);
					return kept;
				},
				// Notes stay approved, so none quotes an error a container wrote
				block: (id, note) =>
					blockTask(
						tasks,
						id,
						options.container
							? `stuck: its container sessions failed or made no progress. See .taskgraph/worktrees/task-${id}.log`
							: note,
						options.tag
					),
				keepTrust,
				leftInReview: () =>
					tasksLeftInReview(this.projectRoot, tasks, git, options.tag)
			});
		} finally {
			// The tasks' own changes (notes, new subtasks) stay approved for the next run
			keepTrust();
			await this.flush(options.tag);
		}
	}

	/**
	 * What `--container` needs (token, a running Docker, a git identity),
	 * checked without claiming anything, so the CLI can stop before it asks
	 * for approval.
	 * @throws ParallelLoopError for the first thing missing
	 */
	async checkContainer(options: {
		image?: string;
		runtime?: string;
	}): Promise<void> {
		await preflightContainer(
			this.projectRoot,
			new TaskWorktrees(this.projectRoot),
			options
		);
	}

	/**
	 * Stop the currently running loop
	 * Signals the loop to stop and nulls the service reference
	 */
	stop(): void {
		if (this.loopService) {
			this.loopService.stop();
			this.loopService = null;
		}
	}

	/**
	 * Check if a loop is currently running
	 */
	getIsRunning(): boolean {
		return this.loopService?.isRunning ?? false;
	}

	// ========== Preset Operations ==========

	/**
	 * Type guard to check if a string is a valid preset name
	 * @param prompt - The string to check
	 * @returns True if the prompt is a valid LoopPreset
	 */
	isPreset(prompt: string): prompt is LoopPreset {
		return checkIsPreset(prompt);
	}

	/**
	 * Resolve a prompt string to its content
	 * For preset names, returns the inlined content
	 * For file paths, reads the file (requires readFile callback)
	 * @param prompt - Either a preset name or a file path
	 * @param readFile - Optional async function to read file content
	 * @returns Promise resolving to the prompt content string
	 */
	async resolvePrompt(
		prompt: LoopPreset | string,
		readFile?: (path: string) => Promise<string>
	): Promise<string> {
		if (checkIsPreset(prompt)) {
			return getPreset(prompt);
		}
		if (!readFile) {
			throw new Error(
				`Custom prompt file requires readFile callback: ${prompt}`
			);
		}
		return readFile(prompt);
	}

	/**
	 * Whether a prompt is a built-in preset that works on TaskGraph tasks
	 * (`default`, `tdd`), so the run starts on `taskgraph next`'s pick
	 */
	isTaskPreset(prompt: string): boolean {
		return isTaskPreset(prompt);
	}

	/**
	 * Get all available preset names
	 * @returns Array of available preset names
	 */
	getAvailablePresets(): LoopPreset[] {
		return [...PRESET_NAMES];
	}

	// ========== Iteration Resolution ==========

	/**
	 * Resolve the number of iterations to use:
	 * - the user's `-n`, when given
	 * - 1 for a pinned task (`--id`)
	 * - the pending and in-progress count (tasks + subtasks) for a task preset
	 * - otherwise 10
	 */
	resolveIterations(options: {
		userIterations?: number;
		preset: string;
		taskId?: string;
		pickableTaskCount?: number;
	}): number {
		if (options.userIterations !== undefined) {
			return options.userIterations;
		}
		return defaultIterations(options);
	}

	// ========== Internal Helpers ==========

	/**
	 * Build a complete LoopConfig from partial input
	 * Applies sensible defaults for any missing fields
	 * @param partial - Partial configuration to merge with defaults
	 * @returns Complete LoopConfig with all required fields
	 */
	private buildConfig(partial: Partial<LoopConfig>): LoopConfig {
		return {
			iterations: partial.iterations ?? 10,
			prompt: partial.prompt ?? 'default',
			// Relative to the project root, where Claude runs and reads it from
			progressFile: path.resolve(
				this.projectRoot,
				partial.progressFile ?? DEFAULT_PROGRESS_FILE
			),
			sleepSeconds: partial.sleepSeconds ?? 5,
			tag: partial.tag,
			taskId: partial.taskId,
			sandbox: partial.sandbox ?? false,
			verbose: partial.verbose ?? false,
			maxTurns: partial.maxTurns,
			maxBudgetUsd: partial.maxBudgetUsd,
			model: partial.model,
			bands: partial.bands ?? this.loopBands(),
			reuseSession: partial.reuseSession,
			resumeMaxContextTokens:
				partial.resumeMaxContextTokens ??
				resolveResumeLimit(this.loopSettings()),
			callbacks: partial.callbacks
		};
	}

	/** The project's `loop.bands`, or the defaults; throws LoopError for a bad one */
	private loopBands(): LoopBand[] {
		return resolveLoopBands(this.loopSettings());
	}

	/** The project config's `loop` key */
	private loopSettings(): unknown {
		return (this.configManager.getConfig() as { loop?: unknown }).loop;
	}
}
