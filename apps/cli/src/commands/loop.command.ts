/**
 * @fileoverview Loop command - thin CLI wrapper over @tm/core's LoopDomain
 */

import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
	assertContainerFlags,
	assertParallelFlags,
	createTmCore,
	DEFAULT_CONTAINER_IMAGE,
	type LoopConfig,
	type LoopIteration,
	type LoopOutputCallbacks,
	type LoopTask,
	MAX_PARALLEL,
	ParallelLoopError,
	type ParallelTask,
	PRESET_NAMES,
	parseLoopCaps,
	parseLoopModel,
	parseParallelCount,
	STOP_SIGNALS,
	type TmCore
} from '@tm/core';
import chalk from 'chalk';
import { Command } from 'commander';
import {
	formatLoopConsent,
	formatLoopDryRun,
	formatLoopIntro,
	formatLoopIterationEnd,
	formatLoopIterationStart,
	formatLoopMessage,
	formatLoopSummary,
	formatSandboxAuth
} from '../ui/formatters/loop-formatters.js';
import { terminalSafe } from '../ui/formatters/markdown-formatters.js';
import {
	formatParallelHeader,
	formatParallelSummary,
	formatParallelTaskLines
} from '../ui/formatters/parallel-loop-formatters.js';
import { terminalWidth } from '../ui/layout/helpers.js';
import { confirm } from '../utils/confirm.js';
import { displayCommandHeader } from '../utils/display-helpers.js';
import { displayError, printError } from '../utils/error-handler.js';
import { getProjectRoot } from '../utils/project-root.js';
import { projectOption, tagOption } from '../utils/shared-options.js';

export interface LoopCommandOptions {
	iterations?: string;
	id?: string;
	prompt?: string;
	progressFile?: string;
	tag?: string;
	project?: string;
	sandbox?: boolean;
	trust?: boolean;
	output?: boolean;
	verbose?: boolean;
	parallel?: string;
	container?: boolean;
	containerImage?: string;
	merge?: boolean;
	maxTurns?: string;
	maxBudgetUsd?: string;
	model?: string;
	reuseSession?: boolean;
	dryRun?: boolean;
}

/**
 * First run in a project, or the task text or project instructions changed
 * since the approval: `loop` turns Claude's permission prompts off, so it
 * asks first. `go` asks the same before its first step.
 * With --parallel there's no sandbox to suggest instead.
 * @param run - A serial run's prompt and progress file: a custom prompt file is
 *   checked too, and the progress file when the prompt attaches it
 * @returns false when the run must not start; what was printed says why and
 *   the exit code is set
 */
export async function confirmLoopTrust(
	loop: Pick<TmCore['loop'], 'isTrusted' | 'trust'>,
	parallel?: number,
	run?: { prompt: string; progressFile: string }
): Promise<boolean> {
	if (loop.isTrusted(run)) return true;
	const consent = formatLoopConsent(parallel);
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		printError(consent.error, consent.hint);
		process.exitCode = 1;
		return false;
	}
	console.log(consent.statement);
	if (!(await confirm(consent.question, consent.cancelled))) {
		// Not an error, but nothing ran: a script or `go` must not carry on
		process.exitCode = 1;
		return false;
	}
	loop.trust(run);
	return true;
}

export class LoopCommand extends Command {
	private tmCore!: TmCore;

	constructor(name?: string) {
		super(name || 'loop');

		this.description('Have Claude Code work through your tasks')
			.option('-n, --iterations <number>', 'Maximum iterations')
			.option(
				'-i, --id <id>',
				'Work on this task or subtask instead of the next one (1 iteration unless -n is given)'
			)
			.option(
				'--prompt <preset|path>',
				`Preset name (${PRESET_NAMES.join(', ')}) or path to custom prompt file`,
				'default'
			)
			.option(
				'--progress-file <path>',
				'Path to progress log file',
				'.taskgraph/progress.txt'
			)
			.addOption(tagOption())
			.addOption(projectOption())
			.option('--sandbox', 'Run Claude in Docker sandbox mode')
			.option(
				'--trust',
				'Run Claude without permission prompts in this project, without asking first (for scripts)'
			)
			.option(
				'--no-output',
				"Hide Claude's output; show only each iteration's status"
			)
			.option('-v, --verbose', "Show Claude's work in real-time")
			.option(
				'--max-turns <n>',
				"Stop each Claude Code run after n turns (claude's --max-turns)"
			)
			.option(
				'--max-budget-usd <amount>',
				'Stop the run once it has spent this many US dollars; each Claude Code run gets what is left'
			)
			.option(
				'--model <model>',
				"Run every iteration on this model instead of the one the task's complexity picks"
			)
			.option(
				'--reuse-session',
				"Resume the last iteration's Claude Code session for the next task instead of starting a new one"
			)
			.option(
				'--dry-run',
				'Show the tasks a run would work, in order, and the model each would use, without starting Claude Code'
			)
			.option(
				'--parallel <n>',
				`Run up to n ready tasks at once (1-${MAX_PARALLEL}), each in its own git worktree and branch`
			)
			.option(
				'--merge',
				'With --parallel: merge each finished branch, mark its task done and run the next wave, until nothing is ready'
			)
			.option(
				'--container',
				'With --parallel: run each task in its own Docker container (needs CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY)'
			)
			.option(
				'--container-image <image>',
				`Image for --container (default: ${DEFAULT_CONTAINER_IMAGE})`
			)
			.action((options: LoopCommandOptions) => this.execute(options));
	}

	private async execute(options: LoopCommandOptions): Promise<void> {
		if (options.parallel !== undefined) {
			return this.executeParallel(options);
		}
		const prompt = options.prompt || 'default';
		const progressFile = options.progressFile || '.taskgraph/progress.txt';

		try {
			assertContainerFlags(options);
			const caps = parseLoopCaps(options);
			const model = parseLoopModel(options.model);
			const projectRoot = path.resolve(getProjectRoot(options.project));
			this.tmCore = await createTmCore({ projectPath: projectRoot });

			// Check --id before anything else, so a typo costs nothing
			const pinned: LoopTask | undefined =
				options.id !== undefined
					? await this.tmCore.loop.resolveTask(options.id, {
							prompt,
							tag: options.tag
						})
					: undefined;

			// Pending and in-progress count (tasks + subtasks) caps a run of a preset that works on tasks
			const pickableTaskCount =
				this.tmCore.loop.isTaskPreset(prompt) && !pinned
					? await this.tmCore.tasks.getPickableCount(options.tag)
					: undefined;

			// Delegate iteration resolution logic to tm-core
			const iterations = this.tmCore.loop.resolveIterations({
				userIterations: options.iterations
					? parseInt(options.iterations, 10)
					: undefined,
				preset: prompt,
				taskId: pinned?.id,
				pickableTaskCount
			});

			this.validateIterations(String(iterations));

			displayCommandHeader({
				tag: options.tag || this.tmCore.config.getActiveTag(),
				projectRoot: this.tmCore.projectPath
			});

			if (options.dryRun) {
				const plan = await this.tmCore.loop.plan({
					prompt,
					iterations,
					taskId: pinned?.id,
					tag: options.tag,
					model
				});
				const lines = formatLoopDryRun(
					plan,
					{
						isPreset: this.tmCore.loop.isPreset(prompt),
						sandbox: options.sandbox ?? false
					},
					terminalWidth()
				);
				console.log(lines.join('\n'));
				return;
			}

			// No task is ready: say why once, before the sign-in, the approval
			// question and the intro, none of which lead anywhere (#1160, #1281)
			const idle = pinned
				? undefined
				: await this.tmCore.loop.nothingToRun(prompt, options.tag);
			if (idle) {
				console.log(
					formatLoopSummary(idle, undefined, terminalWidth(), options)
				);
				return;
			}

			// Only check sandbox auth when --sandbox flag is used
			if (options.sandbox) {
				this.handleSandboxAuth();
			}

			if (
				!options.sandbox &&
				!options.trust &&
				!(await confirmLoopTrust(this.tmCore.loop, undefined, {
					prompt,
					progressFile
				}))
			) {
				return;
			}

			// The task the run starts on, for presets that work on tasks
			let next: LoopTask | undefined;
			if (!pinned && this.tmCore.loop.isTaskPreset(prompt)) {
				const task = await this.tmCore.tasks.getNext(options.tag);
				if (task) next = { id: String(task.id), title: task.title };
			}
			for (const line of formatLoopIntro(
				{
					prompt,
					isPreset: this.tmCore.loop.isPreset(prompt),
					iterations,
					sandbox: options.sandbox ?? false,
					pinned,
					next
				},
				terminalWidth()
			)) {
				console.log(line);
			}

			// Errors printed during the run, not repeated in the summary
			const shown = new Set<string>();
			const config: Partial<LoopConfig> = {
				iterations,
				prompt,
				progressFile,
				tag: options.tag,
				taskId: pinned?.id,
				sandbox: options.sandbox,
				trusted: options.trust,
				verbose: options.verbose ?? false,
				...caps,
				model,
				reuseSession: options.reuseSession,
				callbacks: this.createOutputCallbacks(
					options.output ?? true,
					pinned?.id,
					shown
				)
			};

			const result = await this.tmCore.loop.run(config);
			console.log();
			console.log(formatLoopSummary(result, shown, terminalWidth(), options));
			// Scripts and CI read the exit code; a stuck or failed loop is a failure
			if (result.finalStatus === 'error' || result.finalStatus === 'blocked') {
				process.exitCode = 1;
			}
		} catch (error: unknown) {
			displayError(error, { skipExit: true });
			process.exit(1);
		}
	}

	/**
	 * `--parallel <n>`: tm-core claims wave-1 tasks and runs one Claude Code
	 * process per worktree; this only shows the status lines and summary.
	 */
	private async executeParallel(options: LoopCommandOptions): Promise<void> {
		const controller = new AbortController();
		let interrupts = 0;
		const onSigint = () => {
			interrupts++;
			// A second Ctrl-C leaves at once, without the cleanup
			if (interrupts > 1) process.exit(130);
			controller.abort();
		};
		const live = process.stdout.isTTY ? new LiveLines() : null;
		let timer: NodeJS.Timeout | undefined;

		try {
			if (options.dryRun) {
				// Which tasks a parallel run starts depends on which finish first
				throw new ParallelLoopError(
					"--dry-run can't be combined with --parallel",
					'Drop --parallel, or run `taskgraph graph` to see what can run at once'
				);
			}
			const parallel = parseParallelCount(options.parallel ?? '');
			assertParallelFlags({
				prompt: options.prompt,
				iterations:
					options.iterations !== undefined
						? Number(options.iterations)
						: undefined,
				sandbox: options.sandbox,
				verbose: options.verbose,
				taskId: options.id
			});
			assertContainerFlags(options);
			const caps = parseLoopCaps(options);
			const model = parseLoopModel(options.model);

			const projectRoot = path.resolve(getProjectRoot(options.project));
			this.tmCore = await createTmCore({ projectPath: projectRoot });
			const container = options.container
				? { image: options.containerImage }
				: undefined;
			// Before asking for approval: a missing token or Docker stops here
			if (container) await this.tmCore.loop.checkContainer(container);
			if (
				!options.trust &&
				!(await confirmLoopTrust(this.tmCore.loop, parallel))
			)
				return;

			const logsDir = '.taskgraph/worktrees';
			const tasks: ParallelTask[] = [];
			const lines = () =>
				formatParallelTaskLines(tasks, { width: terminalWidth() });
			const render = () =>
				live?.render([
					formatParallelHeader(tasks.length, logsDir, terminalWidth()),
					...lines()
				]);
			const upsert = (task: ParallelTask) => {
				const i = tasks.findIndex((t) => t.id === task.id);
				if (i === -1) tasks.push(task);
				else tasks[i] = task;
			};

			// Closing the terminal or a kill stops the tasks too: Claude runs in
			// its own process group and wouldn't get the signal
			for (const sig of STOP_SIGNALS) process.on(sig, onSigint);
			if (live) timer = setInterval(render, 1000);
			const result = await this.tmCore.loop.runParallel({
				parallel,
				tag: options.tag,
				trusted: true,
				container,
				merge: options.merge,
				...caps,
				model,
				signal: controller.signal,
				callbacks: {
					onTaskStart: (task) => {
						if (!live && tasks.length === 0) {
							console.log(
								formatParallelHeader(undefined, logsDir, terminalWidth())
							);
						}
						upsert(task);
						if (live) render();
						else console.log(lines()[tasks.length - 1]);
					},
					onTaskEnd: (task) => {
						upsert(task);
						if (live) render();
						else console.log(lines()[tasks.findIndex((t) => t.id === task.id)]);
					}
				}
			});
			clearInterval(timer);
			if (tasks.length) console.log();
			console.log(
				formatParallelSummary(result, {
					projectRoot: this.tmCore.projectPath,
					parallel,
					container
				})
			);
			if (result.aborted) process.exitCode = 130;
			else if (
				result.errorMessage ||
				result.conflictBranch ||
				result.unmergedIds?.length ||
				result.tasks.some((t) => t.state === 'failed')
			) {
				process.exitCode = 1;
			}
		} catch (error: unknown) {
			displayError(error, { skipExit: true });
			process.exitCode = 1;
		} finally {
			clearInterval(timer);
			for (const sig of STOP_SIGNALS) process.off(sig, onSigint);
		}
	}

	private handleSandboxAuth(): void {
		const authCheck = this.tmCore.loop.checkSandboxAuth();

		if (authCheck.error) {
			throw new Error(authCheck.error);
		}

		if (authCheck.ready) return;

		console.log(formatSandboxAuth(false));

		const authResult = this.tmCore.loop.runInteractiveAuth();
		if (!authResult.success) {
			throw new Error(authResult.error || 'Interactive authentication failed');
		}
		console.log(formatSandboxAuth(true));
	}

	private validateIterations(iterations: string): void {
		const parsed = Number(iterations);
		if (!Number.isInteger(parsed) || parsed < 1) {
			throw new Error(
				`Invalid iterations: ${iterations}. Must be a positive integer.`
			);
		}
	}

	private createOutputCallbacks(
		showOutput: boolean,
		taskId: string | undefined,
		shown: Set<string>
	): LoopOutputCallbacks {
		// The iteration's error already printed as it happened, not repeated on its status line
		let printedError: string | undefined;
		return {
			onIterationStart: (iteration: number, total: number) => {
				printedError = undefined;
				if (showOutput) console.log();
				console.log(formatLoopIterationStart(iteration, total, taskId));
			},
			// --no-output: Claude's text and tool calls aren't printed
			...(showOutput && {
				// Claude's text can carry escape codes from files or pages it read (#890)
				onText: (text: string) => console.log(terminalSafe(text)),
				onToolUse: (toolName: string) =>
					console.log(chalk.dim(`  → ${terminalSafe(toolName)}`)),
				onOutput: (output: string) => console.log(terminalSafe(output))
			}),
			onError: (message: string, severity?: 'warning' | 'error') => {
				if (severity !== 'warning') {
					printedError = message;
					shown.add(message);
				}
				console.error(formatLoopMessage(message, severity, terminalWidth()));
			},
			onStderr: (iteration: number, text: string) => {
				process.stderr.write(
					chalk.dim(`[Iteration ${iteration}] `) + terminalSafe(text)
				);
			},
			onIterationEnd: (iteration: LoopIteration) => {
				if (iteration.message) shown.add(iteration.message);
				console.log(
					formatLoopIterationEnd(iteration, printedError, terminalWidth())
				);
			}
		};
	}

	static register(program: Command, name?: string): LoopCommand {
		const cmd = new LoopCommand(name);
		program.addCommand(cmd);
		return cmd;
	}
}

/** A block of lines redrawn in place on a terminal */
class LiveLines {
	private drawn = 0;

	render(lines: string[]): void {
		let out = this.drawn ? `\x1b[${this.drawn}A\x1b[J` : '';
		for (const line of lines) out += `\x1b[2K${line}\n`;
		process.stdout.write(out);
		// Count rows, not lines: a line wider than the terminal wraps
		const columns = process.stdout.columns || 80;
		this.drawn = lines.reduce(
			(rows, line) =>
				rows +
				Math.max(1, Math.ceil(stripVTControlCharacters(line).length / columns)),
			0
		);
	}
}
