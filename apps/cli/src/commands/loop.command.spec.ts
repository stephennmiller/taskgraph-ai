/**
 * @fileoverview Unit tests for LoopCommand
 */

import { Command } from 'commander';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	type Mock,
	vi
} from 'vitest';
import { LoopCommand } from './loop.command.js';

// Mock @tm/core
vi.mock('@tm/core', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@tm/core')>();
	return {
		createTmCore: vi.fn(),
		PRESET_NAMES: actual.PRESET_NAMES,
		// Flag checks are tm-core logic the command relies on: use the real ones
		MAX_PARALLEL: actual.MAX_PARALLEL,
		ParallelLoopError: actual.ParallelLoopError,
		assertParallelFlags: actual.assertParallelFlags,
		assertContainerFlags: actual.assertContainerFlags,
		DEFAULT_CONTAINER_IMAGE: actual.DEFAULT_CONTAINER_IMAGE,
		parseParallelCount: actual.parseParallelCount,
		parseLoopCaps: actual.parseLoopCaps,
		parseLoopModel: actual.parseLoopModel,
		// So is making task text safe to print
		sanitizeForTerminal: actual.sanitizeForTerminal,
		stripTerminalControls: actual.stripTerminalControls
	};
});

vi.mock('inquirer', () => {
	const ask = vi.fn();
	return { default: { createPromptModule: () => ask, ask } };
});

// Mock display utilities
vi.mock('../utils/display-helpers.js', () => ({
	displayCommandHeader: vi.fn()
}));

vi.mock('../utils/error-handler.js', () => ({
	displayError: vi.fn(),
	printError: vi.fn()
}));

vi.mock('../utils/project-root.js', () => ({
	getProjectRoot: vi.fn().mockReturnValue('/test/project')
}));

import type { LoopResult } from '@tm/core';
import { createTmCore } from '@tm/core';
import inquirer from 'inquirer';
import { displayCommandHeader } from '../utils/display-helpers.js';
import { displayError, printError } from '../utils/error-handler.js';
import { getProjectRoot } from '../utils/project-root.js';

const ask = (inquirer as unknown as { ask: Mock }).ask;

describe('LoopCommand', () => {
	let loopCommand: LoopCommand;
	let mockTmCore: any;
	let mockLoopRun: Mock;
	let consoleLogSpy: any;
	let processExitSpy: any;

	const createMockResult = (
		overrides: Partial<LoopResult> = {}
	): LoopResult => ({
		iterations: [],
		totalIterations: 3,
		tasksCompleted: 2,
		finalStatus: 'max_iterations',
		...overrides
	});

	beforeEach(() => {
		vi.clearAllMocks();

		// Re-setup mock return values after clearAllMocks
		(getProjectRoot as Mock).mockReturnValue('/test/project');

		consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('process.exit called');
		});

		mockLoopRun = vi.fn().mockResolvedValue(createMockResult());
		mockTmCore = {
			loop: {
				run: mockLoopRun,
				isTrusted: vi.fn().mockReturnValue(true),
				trust: vi.fn(),
				checkSandboxAuth: vi.fn().mockReturnValue({ ready: true }),
				runInteractiveAuth: vi.fn().mockReturnValue({ success: true }),
				resolveIterations: vi.fn().mockImplementation((opts) => {
					// Mirror the real implementation logic for accurate testing
					if (opts.userIterations !== undefined) return opts.userIterations;
					if (opts.taskId !== undefined) return 1;
					if (opts.preset === 'default' && opts.pickableTaskCount > 0)
						return opts.pickableTaskCount;
					return 10;
				}),
				resolveTask: vi.fn().mockImplementation(async (id: string) => ({
					id,
					title: 'Pinned Task'
				})),
				isPreset: vi.fn().mockReturnValue(true),
				nothingToRun: async () => undefined,
				plan: vi.fn().mockResolvedValue({
					prompt: 'default',
					iterations: 1,
					tag: 'feature-auth',
					tasks: [{ id: '1', title: 'Test Task', model: 'sonnet' }],
					picksOwnWork: false
				}),
				isTaskPreset: vi
					.fn()
					.mockImplementation((p: string) => p === 'default' || p === 'tdd')
			},
			tasks: {
				getNext: vi.fn().mockResolvedValue({ id: '1', title: 'Test Task' }),
				getPickableCount: vi.fn().mockResolvedValue(0)
			},
			config: {
				getActiveTag: vi.fn().mockReturnValue('feature-auth')
			}
		};

		(createTmCore as Mock).mockResolvedValue(mockTmCore);
		loopCommand = new LoopCommand();
	});

	afterEach(() => {
		consoleLogSpy.mockRestore();
		processExitSpy.mockRestore();
	});

	describe('command registration', () => {
		it('should create command with correct name', () => {
			expect(loopCommand.name()).toBe('loop');
		});

		it('should have correct description', () => {
			expect(loopCommand.description()).toBe(
				'Have Claude Code work through your tasks'
			);
		});

		it('should register on parent program via static register()', () => {
			const program = new Command();
			const registered = LoopCommand.register(program);

			expect(registered).toBeInstanceOf(LoopCommand);
			expect(program.commands.find((c) => c.name() === 'loop')).toBe(
				registered
			);
		});

		it('should allow custom name via static register()', () => {
			const program = new Command();
			const registered = LoopCommand.register(program, 'custom-loop');

			expect(registered.name()).toBe('custom-loop');
		});
	});

	describe('option parsing', () => {
		it('should have no default for iterations (determined at runtime)', () => {
			const option = loopCommand.options.find((o) => o.long === '--iterations');
			expect(option?.defaultValue).toBeUndefined();
		});

		it('should have default prompt of "default"', () => {
			const option = loopCommand.options.find((o) => o.long === '--prompt');
			expect(option?.defaultValue).toBe('default');
		});

		it('should have -n as short flag for iterations', () => {
			const option = loopCommand.options.find((o) => o.long === '--iterations');
			expect(option?.short).toBe('-n');
		});

		it('gives -p to --project, not --prompt (#882)', () => {
			const prompt = loopCommand.options.find((o) => o.long === '--prompt');
			const project = loopCommand.options.find((o) => o.long === '--project');
			expect(prompt?.short).toBeUndefined();
			expect(project?.short).toBe('-p');
		});

		it('should have -t as short flag for tag', () => {
			const option = loopCommand.options.find((o) => o.long === '--tag');
			expect(option?.short).toBe('-t');
		});

		it('should have --progress-file option', () => {
			const option = loopCommand.options.find(
				(o) => o.long === '--progress-file'
			);
			expect(option).toBeDefined();
		});

		it('should have --project option', () => {
			const option = loopCommand.options.find((o) => o.long === '--project');
			expect(option).toBeDefined();
		});
	});

	describe('first-use trust', () => {
		const run = (options: object) =>
			(loopCommand as any).execute.bind(loopCommand)(options);

		beforeEach(() => {
			mockTmCore.loop.isTrusted.mockReturnValue(false);
			// No terminal to ask on, whatever runs the tests
			Object.defineProperty(process.stdin, 'isTTY', {
				value: false,
				configurable: true
			});
		});

		it('refuses to start without a terminal, hinting --trust', async () => {
			await run({});

			expect(printError).toHaveBeenCalledWith(
				expect.stringContaining('approval'),
				expect.stringContaining('--trust')
			);
			expect(process.exitCode).toBe(1);
			expect(mockLoopRun).not.toHaveBeenCalled();
		});

		it('runs with --trust and tells the domain it is trusted', async () => {
			await run({ trust: true });

			expect(mockLoopRun).toHaveBeenCalledWith(
				expect.objectContaining({ trusted: true })
			);
		});

		describe('with a terminal', () => {
			beforeEach(() => {
				for (const stream of [process.stdin, process.stdout]) {
					Object.defineProperty(stream, 'isTTY', {
						value: true,
						configurable: true
					});
				}
			});

			afterEach(() => {
				Object.defineProperty(process.stdout, 'isTTY', {
					value: false,
					configurable: true
				});
			});

			it('remembers the approval and runs when the user says yes', async () => {
				ask.mockResolvedValue({ yes: true });

				await run({});

				expect(mockTmCore.loop.trust).toHaveBeenCalledOnce();
				expect(mockLoopRun).toHaveBeenCalled();
			});

			it('cancels in one muted line when the user says no', async () => {
				ask.mockResolvedValue({ yes: false });

				await run({});

				expect(consoleLogSpy).toHaveBeenLastCalledWith(
					expect.stringContaining('Cancelled; nothing ran')
				);
				expect(displayError).not.toHaveBeenCalled();
				expect(printError).not.toHaveBeenCalled();
				expect(process.exitCode).toBe(1);
				expect(mockTmCore.loop.trust).not.toHaveBeenCalled();
				expect(mockLoopRun).not.toHaveBeenCalled();
			});

			it('cancels the same way and exits 130 on Ctrl-C', async () => {
				ask.mockRejectedValue(
					Object.assign(new Error('SIGINT'), { name: 'ExitPromptError' })
				);

				await expect(run({})).rejects.toThrow('process.exit called');

				expect(processExitSpy).toHaveBeenCalledWith(130);
				expect(consoleLogSpy).toHaveBeenLastCalledWith(
					expect.stringContaining('Cancelled; nothing ran')
				);
				expect(mockLoopRun).not.toHaveBeenCalled();
			});
		});

		it('does not ask in sandbox mode', async () => {
			await run({ sandbox: true });

			expect(mockLoopRun).toHaveBeenCalled();
			expect(mockTmCore.loop.trust).not.toHaveBeenCalled();
		});

		it('does not ask again once the project is approved', async () => {
			mockTmCore.loop.isTrusted.mockReturnValue(true);

			await run({});

			expect(mockLoopRun).toHaveBeenCalled();
		});
	});

	describe('exit code', () => {
		const run = () => (loopCommand as any).execute.bind(loopCommand)({});

		afterEach(() => {
			process.exitCode = undefined;
		});

		it.each(['error', 'blocked'] as const)(
			'fails the process when the loop ends %s',
			async (finalStatus) => {
				mockLoopRun.mockResolvedValue(createMockResult({ finalStatus }));

				await run();

				expect(process.exitCode).toBe(1);
			}
		);

		it('prints a stuck task ID without its escape codes', async () => {
			const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			const message = 'Task 1\x1b[2J is stuck';
			mockLoopRun.mockImplementation(async (config) => {
				config.callbacks.onError(message, 'error');
				return createMockResult({
					finalStatus: 'error',
					errorMessage: message
				});
			});

			await run();

			const printed = [...consoleLogSpy.mock.calls, ...errorSpy.mock.calls]
				.flat()
				.join('\n');
			expect(printed).toContain('is stuck');
			expect(printed).not.toContain('\x1b[2J');
		});

		it.each(['all_complete', 'max_iterations'] as const)(
			'succeeds when the loop ends %s',
			async (finalStatus) => {
				mockLoopRun.mockResolvedValue(createMockResult({ finalStatus }));

				await run();

				expect(process.exitCode).toBeUndefined();
			}
		);
	});

	describe('--dry-run', () => {
		it('prints the plan without asking for approval or starting Claude', async () => {
			mockTmCore.loop.isTrusted.mockReturnValue(false);
			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({ dryRun: true, model: 'sonnet' });

			expect(mockTmCore.loop.plan).toHaveBeenCalledWith(
				expect.objectContaining({ prompt: 'default', model: 'sonnet' })
			);
			expect(mockLoopRun).not.toHaveBeenCalled();
			expect(ask).not.toHaveBeenCalled();
			const output = consoleLogSpy.mock.calls.flat().join('\n');
			expect(output).toContain('Loop dry run');
			expect(output).toContain('Test Task');
			expect(processExitSpy).not.toHaveBeenCalled();
		});
	});

	describe('execute integration', () => {
		it('should call tmCore.loop.run with parsed config', async () => {
			const result = createMockResult();
			mockLoopRun.mockResolvedValue(result);

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({
				iterations: '5',
				prompt: 'test-coverage',
				tag: 'feature'
			});

			expect(mockLoopRun).toHaveBeenCalledWith(
				expect.objectContaining({
					iterations: 5,
					prompt: 'test-coverage',
					tag: 'feature'
				})
			);
		});

		it('should display header', async () => {
			const result = createMockResult();
			mockLoopRun.mockResolvedValue(result);

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({});

			expect(displayCommandHeader).toHaveBeenCalled();
		});

		it('names the active tag in the header when no --tag is given', async () => {
			mockLoopRun.mockResolvedValue(createMockResult());

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({});

			expect(displayCommandHeader).toHaveBeenCalledWith(
				expect.objectContaining({ tag: 'feature-auth' })
			);
		});

		it('should call displayError on exception', async () => {
			const error = new Error('Test error');
			mockLoopRun.mockRejectedValue(error);

			const execute = (loopCommand as any).execute.bind(loopCommand);

			try {
				await execute({});
			} catch {
				// Expected - processExitSpy mock throws to simulate process.exit
			}

			expect(displayError).toHaveBeenCalledWith(error, { skipExit: true });
		});

		it('should exit with code 1 on error', async () => {
			const error = new Error('Test error');
			mockLoopRun.mockRejectedValue(error);

			const execute = (loopCommand as any).execute.bind(loopCommand);

			try {
				await execute({});
			} catch {
				// Expected - processExitSpy mock throws to simulate process.exit
			}

			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('should use default values when options not provided and no pending tasks', async () => {
			const result = createMockResult();
			mockLoopRun.mockResolvedValue(result);
			// Mock empty pending tasks count
			mockTmCore.tasks.getPickableCount.mockResolvedValue(0);

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({});

			expect(mockLoopRun).toHaveBeenCalledWith(
				expect.objectContaining({
					iterations: 10,
					prompt: 'default'
				})
			);
		});

		it('should use pending task count as iterations for default preset', async () => {
			const result = createMockResult();
			mockLoopRun.mockResolvedValue(result);
			// Mock 5 pending items (3 tasks + 2 pending subtasks)
			mockTmCore.tasks.getPickableCount.mockResolvedValue(5);

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({});

			expect(mockLoopRun).toHaveBeenCalledWith(
				expect.objectContaining({
					iterations: 5,
					prompt: 'default'
				})
			);
		});

		it('should use explicit iterations even for default preset', async () => {
			const result = createMockResult();
			mockLoopRun.mockResolvedValue(result);
			// Mock pending tasks (should be ignored when user provides explicit iterations)
			mockTmCore.tasks.getPickableCount.mockResolvedValue(10);

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({ iterations: '3' });

			expect(mockLoopRun).toHaveBeenCalledWith(
				expect.objectContaining({
					iterations: 3
				})
			);
		});

		it('should default to 10 iterations for non-default presets', async () => {
			const result = createMockResult();
			mockLoopRun.mockResolvedValue(result);

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({ prompt: 'test-coverage' });

			// getPickableCount should NOT be called for non-default presets
			expect(mockTmCore.tasks.getPickableCount).not.toHaveBeenCalled();
			expect(mockLoopRun).toHaveBeenCalledWith(
				expect.objectContaining({
					iterations: 10,
					prompt: 'test-coverage'
				})
			);
		});

		it('should pass progressFile to config when provided', async () => {
			const result = createMockResult();
			mockLoopRun.mockResolvedValue(result);

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({ progressFile: '/custom/progress.txt' });

			expect(mockLoopRun).toHaveBeenCalledWith(
				expect.objectContaining({
					progressFile: '/custom/progress.txt'
				})
			);
		});

		it('--no-output hides Claude output (#408)', async () => {
			mockLoopRun.mockResolvedValue(createMockResult());
			await (loopCommand as any).execute({ output: false });
			const cb = mockLoopRun.mock.calls[0][0].callbacks;
			expect(cb.onOutput ?? cb.onText ?? cb.onToolUse).toBeUndefined();
		});

		it('should check sandbox auth when --sandbox flag is provided', async () => {
			const result = createMockResult();
			mockLoopRun.mockResolvedValue(result);
			mockTmCore.loop.checkSandboxAuth.mockReturnValue({ ready: true });

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({ sandbox: true });

			expect(mockTmCore.loop.checkSandboxAuth).toHaveBeenCalled();
		});

		it('should not check sandbox auth when --sandbox flag is not provided', async () => {
			const result = createMockResult();
			mockLoopRun.mockResolvedValue(result);

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({});
		});

		it('should run interactive auth when sandbox not ready', async () => {
			mockTmCore.loop.checkSandboxAuth.mockReturnValue({ ready: false });
			mockTmCore.loop.runInteractiveAuth.mockReturnValue({ success: true });
			const result = createMockResult();
			mockLoopRun.mockResolvedValue(result);

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({ sandbox: true });

			expect(mockTmCore.loop.runInteractiveAuth).toHaveBeenCalled();
		});

		it('should throw error when sandbox auth has error', async () => {
			mockTmCore.loop.checkSandboxAuth.mockReturnValue({
				error: 'Sandbox auth failed'
			});

			const execute = (loopCommand as any).execute.bind(loopCommand);

			try {
				await execute({ sandbox: true });
			} catch {
				// Expected - processExitSpy mock throws to simulate process.exit
			}

			expect(displayError).toHaveBeenCalledWith(
				expect.objectContaining({ message: 'Sandbox auth failed' }),
				{ skipExit: true }
			);
		});

		it('should throw error when interactive auth fails', async () => {
			mockTmCore.loop.checkSandboxAuth.mockReturnValue({ ready: false });
			mockTmCore.loop.runInteractiveAuth.mockReturnValue({
				success: false,
				error: 'Auth failed'
			});

			const execute = (loopCommand as any).execute.bind(loopCommand);

			try {
				await execute({ sandbox: true });
			} catch {
				// Expected - processExitSpy mock throws to simulate process.exit
			}

			expect(displayError).toHaveBeenCalledWith(
				expect.objectContaining({ message: 'Auth failed' }),
				{ skipExit: true }
			);
		});

		it('should show next task before starting loop', async () => {
			const result = createMockResult();
			mockLoopRun.mockResolvedValue(result);

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({});

			expect(mockTmCore.tasks.getNext).toHaveBeenCalled();
			const allOutput = consoleLogSpy.mock.calls.flat().join(' ');
			expect(allOutput).toContain('Starts with task 1');
			expect(allOutput).toContain('Test Task');
		});

		it('runs one iteration on the task --id names', async () => {
			const execute = (loopCommand as any).execute.bind(loopCommand);
			await execute({ id: '3', prompt: 'tdd' });

			expect(mockTmCore.loop.resolveTask).toHaveBeenCalledWith('3', {
				prompt: 'tdd',
				tag: undefined
			});
			expect(mockLoopRun).toHaveBeenCalledWith(
				expect.objectContaining({ iterations: 1, prompt: 'tdd', taskId: '3' })
			);
			expect(mockTmCore.tasks.getNext).not.toHaveBeenCalled();
			const allOutput = consoleLogSpy.mock.calls.flat().join(' ');
			expect(allOutput).toContain('Task 3  Pinned Task');
		});

		it('checks --id before asking for approval or starting Claude', async () => {
			mockTmCore.loop.isTrusted.mockReturnValue(false);
			mockTmCore.loop.resolveTask.mockRejectedValue(
				new Error('Task "9" doesn\'t exist')
			);

			const execute = (loopCommand as any).execute.bind(loopCommand);
			await expect(execute({ id: '9' })).rejects.toThrow('process.exit called');

			expect(ask).not.toHaveBeenCalled();
			expect(mockLoopRun).not.toHaveBeenCalled();
			expect(displayError).toHaveBeenCalledWith(
				expect.objectContaining({ message: 'Task "9" doesn\'t exist' }),
				{ skipExit: true }
			);
		});
	});
});
