/**
 * @fileoverview What each iteration costs, and the --max-turns and
 * --max-budget-usd caps (#837). The fake Claude prints stream-json, the
 * last event a `result` with the run's cost and turns.
 */

import * as childProcess from 'node:child_process';
import * as fsPromises from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoopConfig } from '../types.js';
import { fakeClaude } from './fake-claude.js';
import { parseLoopCaps } from './iteration-limits.js';
import { LoopService } from './loop.service.js';

vi.mock('node:child_process');
vi.mock('node:fs/promises');

/** stream-json output: an assistant message, then the result event */
const streamJson = (result: Record<string, unknown>) =>
	[
		JSON.stringify({
			type: 'assistant',
			message: { content: [{ type: 'text', text: 'Working' }] }
		}),
		JSON.stringify({ type: 'result', subtype: 'success', ...result }),
		''
	].join('\n');

const spends =
	(cost: number, turns: number, status = 0) =>
	() =>
		fakeClaude({
			stdout: streamJson({
				result: 'Did one task',
				total_cost_usd: cost,
				num_turns: turns
			}),
			status
		}) as never;

const config = (fields: Partial<LoopConfig> = {}): LoopConfig => ({
	prompt: 'default',
	iterations: 1,
	sleepSeconds: 0,
	progressFile: '/test/progress.txt',
	...fields
});

const argsOf = (call: number) =>
	vi.mocked(childProcess.spawn).mock.calls[call][1] as string[];
const flag = (args: string[], name: string) => {
	const at = args.indexOf(name);
	return at === -1 ? undefined : args[at + 1];
};
const written = () =>
	vi
		.mocked(fsPromises.appendFile)
		.mock.calls.map((c) => String(c[1]))
		.join('');

describe('LoopService cost and caps', () => {
	const spawn = vi.mocked(childProcess.spawn);
	let service: LoopService;

	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(fsPromises.mkdir).mockResolvedValue(undefined);
		vi.mocked(fsPromises.appendFile).mockResolvedValue(undefined);
		service = new LoopService({ projectRoot: '/test/project' });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	it.each([
		['quiet', false],
		['--verbose', true]
	])(
		'records cost and turns from the result event (%s)',
		async (_, verbose) => {
			spawn.mockImplementation(spends(0.4213, 12));
			const onOutput = vi.fn();

			const result = await service.run(
				config({ verbose, callbacks: { onOutput } })
			);

			expect(flag(argsOf(0), '--output-format')).toBe('stream-json');
			expect(argsOf(0)).toContain('--verbose');
			expect(result.iterations[0]).toMatchObject({
				status: 'success',
				costUsd: 0.4213,
				turns: 12
			});
			expect(result).toMatchObject({ totalCostUsd: 0.4213, totalTurns: 12 });
			expect(result.totalDurationMs).toBe(result.iterations[0].duration);
			expect(result.totalDurationMs).toEqual(expect.any(Number));
			// Quiet mode prints the reply, not the JSON events
			if (!verbose) expect(onOutput).toHaveBeenCalledWith('Did one task');
		}
	);

	it("adds each iteration's cost and time to the task it started on, and only once Claude Code ran", async () => {
		spawn.mockImplementation(spends(0.4, 3));
		const recordSpend = vi.fn().mockRejectedValueOnce(new Error('locked'));
		const onError = vi.fn();
		const ready = ['7.2', '8'];
		service = new LoopService({
			projectRoot: '/test/project',
			findReadyTask: async () => ready.shift(),
			recordSpend
		});

		await service.run(
			config({ iterations: 2, tag: 'feat', callbacks: { onError } })
		);

		const run = { usd: 0.4, durationMs: expect.any(Number) };
		expect(recordSpend.mock.calls).toEqual([
			['7.2', run, 'feat'],
			['8', run, 'feat']
		]);
		// A failed write warns and the run goes on
		expect(onError).toHaveBeenCalledWith(
			"Couldn't add the iteration's spend to task 7.2: locked",
			'warning'
		);

		// Claude Code never started: nothing to add
		recordSpend.mockClear();
		spawn.mockImplementation(
			() =>
				fakeClaude({
					error: Object.assign(new Error('spawn claude ENOENT'), {
						code: 'ENOENT'
					})
				}) as never
		);
		await service.run(config({ taskId: '3' }));
		expect(recordSpend).not.toHaveBeenCalled();
	});

	it("quiet mode doesn't print the JSON events of a run that died before its result event", async () => {
		const events = streamJson({ result: 'x' }).split('\n')[0];
		spawn.mockImplementation(
			() =>
				fakeClaude({
					stdout: `${events}\nplain text\n${events}\n`,
					status: 1
				}) as never
		);
		const onOutput = vi.fn();

		const result = await service.run(config({ callbacks: { onOutput } }));

		expect(onOutput).toHaveBeenCalledWith('plain text\n');
		expect(result.iterations[0]).toMatchObject({
			status: 'error',
			message: 'Exit code 1: plain text'
		});
	});

	it('reads completion markers from the result text', async () => {
		spawn.mockImplementation(
			() =>
				fakeClaude({
					stdout: streamJson({
						result: 'All done\n<loop-complete>DONE</loop-complete>',
						total_cost_usd: 0.1,
						num_turns: 2
					})
				}) as never
		);

		const result = await service.run(config({ iterations: 3 }));

		expect(result.finalStatus).toBe('all_complete');
		expect(result.totalIterations).toBe(1);
	});

	it('leaves cost out when the result event has none, or the wrong type', async () => {
		spawn.mockImplementation(
			() =>
				fakeClaude({
					stdout: streamJson({ result: 'ok', total_cost_usd: '0.5' })
				}) as never
		);

		const result = await service.run(config());

		expect(result.iterations[0].costUsd).toBeUndefined();
		expect(result.totalCostUsd).toBeUndefined();
	});

	it('logs each iteration and the total in the progress file', async () => {
		spawn.mockImplementation(spends(0.6, 5));

		await service.run(config({ iterations: 2 }));

		expect(written()).toMatch(
			/# Iteration 1: success · \$0\.60 · 5 turns · \d+s\n/
		);
		expect(written()).toMatch(/# Iteration 2: success · \$0\.60 · 5 turns/);
		expect(written()).toContain('- Spent: $1.20 · 10 turns');
	});

	it('passes --max-turns to every claude -p and says when Claude hit it', async () => {
		spawn.mockImplementation(
			() =>
				fakeClaude({
					stdout: streamJson({
						subtype: 'error_max_turns',
						total_cost_usd: 0.2,
						num_turns: 3
					}),
					status: 1
				}) as never
		);

		const result = await service.run(config({ maxTurns: 3 }));

		expect(flag(argsOf(0), '--max-turns')).toBe('3');
		expect(result.iterations[0]).toMatchObject({
			status: 'error',
			message: 'Claude Code reached the --max-turns limit',
			turns: 3
		});
		// Its last iteration failed, so the run did (#861)
		expect(result).toMatchObject({
			finalStatus: 'error',
			errorMessage: 'Claude Code reached the --max-turns limit'
		});
		expect(written()).toContain(
			'# Iteration 1: error · Claude Code reached the --max-turns limit · $0.20 · 3 turns'
		);
	});

	it('gives each iteration what is left of --max-budget-usd and stops once it is spent', async () => {
		spawn.mockImplementation(spends(0.6, 5));

		const result = await service.run(
			config({ iterations: 5, maxBudgetUsd: 1 })
		);

		expect(spawn).toHaveBeenCalledTimes(2);
		expect(flag(argsOf(0), '--max-budget-usd')).toBe('1');
		expect(flag(argsOf(1), '--max-budget-usd')).toBe('0.4');
		expect(result).toMatchObject({
			finalStatus: 'budget_reached',
			totalIterations: 2,
			totalCostUsd: 1.2
		});
		expect(written()).toContain('- Final status: budget_reached');
	});

	it('stops as budget_reached instead of starting an iteration on a few cents (#971)', async () => {
		spawn.mockImplementation(spends(0.9, 5));

		const result = await service.run(
			config({ iterations: 5, maxBudgetUsd: 1 })
		);

		expect(spawn).toHaveBeenCalledTimes(1);
		expect(result.finalStatus).toBe('budget_reached');
	});

	it('still runs a whole budget smaller than the floor', async () => {
		spawn.mockImplementation(spends(0.05, 1));

		await service.run(config({ iterations: 5, maxBudgetUsd: 0.1 }));

		expect(spawn).toHaveBeenCalledTimes(1);
	});

	it.each([
		['quiet', false],
		['--verbose', true]
	])(
		'counts an iteration killed before its result event at the budget it was given (%s)',
		async (_, verbose) => {
			vi.useFakeTimers();
			vi.stubEnv('TASKGRAPH_LOOP_TIMEOUT_MS', '1000');
			spawn.mockImplementation(() => fakeClaude({ hang: true }) as never);

			const run = service.run(
				config({ iterations: 5, maxBudgetUsd: 1.5, verbose })
			);
			await vi.advanceTimersByTimeAsync(1000);
			const result = await run;

			// It could have spent all 1.5 it was given, so no second iteration starts
			expect(spawn).toHaveBeenCalledTimes(1);
			expect(result.iterations[0]).toMatchObject({
				status: 'error',
				costUsd: 1.5,
				costUnknown: true
			});
			// A failed iteration, not the budget, ended the run (#861)
			expect(result).toMatchObject({
				finalStatus: 'error',
				totalCostUsd: 1.5
			});
			expect(result.errorMessage).toContain('Claude produced no output');
			expect(written()).toMatch(
				/# Iteration 1: error · Claude produced no output .+ · cost unknown, counted as \$1\.50 · \d+s\n/
			);
		}
	);

	it('counts nothing for an iteration that reported no cost when there is no budget', async () => {
		spawn.mockImplementation(() => fakeClaude({ status: null }) as never);

		const result = await service.run(config());

		expect(result.iterations[0]).toMatchObject({ costUnknown: true });
		expect(result.iterations[0].costUsd).toBeUndefined();
		expect(result.totalCostUsd).toBeUndefined();
	});

	it.each([
		['quiet', false],
		['--verbose', true]
	])(
		'counts an iteration that died mid-run (exit 137, no result event) at its budget (%s)',
		async (_, verbose) => {
			const started = streamJson({ result: 'x' }).split('\n')[0];
			spawn.mockImplementation(
				() => fakeClaude({ stdout: `${started}\n`, status: 137 }) as never
			);

			const result = await service.run(
				config({ iterations: 5, maxBudgetUsd: 2, verbose })
			);

			expect(spawn).toHaveBeenCalledTimes(1);
			expect(result.iterations[0]).toMatchObject({
				status: 'error',
				costUsd: 2,
				costUnknown: true
			});
			// A crash, not a budget stop (#861)
			expect(result).toMatchObject({
				finalStatus: 'error',
				errorMessage: 'Exit code 137'
			});
		}
	);

	it('ends as budget_reached when Claude stopped at the budget it was given (#861)', async () => {
		spawn.mockImplementation(
			() =>
				fakeClaude({
					stdout: streamJson({
						subtype: 'error_max_budget_usd',
						total_cost_usd: 1,
						num_turns: 4
					}),
					status: 1
				}) as never
		);

		const result = await service.run(
			config({ iterations: 3, maxBudgetUsd: 1 })
		);

		expect(spawn).toHaveBeenCalledTimes(1);
		expect(result.iterations[0].message).toBe(
			'Claude Code reached the --max-budget-usd limit'
		);
		expect(result.finalStatus).toBe('budget_reached');
	});

	it("marks the total partial when an iteration's cost is unknown and there is no budget (#861)", async () => {
		const started = streamJson({ result: 'x' }).split('\n')[0];
		spawn
			.mockImplementationOnce(spends(0.3, 2))
			.mockImplementationOnce(
				() => fakeClaude({ stdout: `${started}\n`, status: 137 }) as never
			)
			.mockImplementationOnce(spends(0.2, 1));

		const result = await service.run(config({ iterations: 3 }));

		expect(result).toMatchObject({ totalCostUsd: 0.5, costPartial: true });
		expect(written()).toMatch(
			/# Iteration 2: error · Exit code 137 · cost unknown · \d+s\n/
		);
		expect(written()).toContain('- Spent: at least $0.50 · 3 turns');
	});

	it('counts nothing for a claude that failed before it started (no events)', async () => {
		spawn.mockImplementation(
			() =>
				fakeClaude({
					stderr: "error: unknown option '--max-budget-usd'\n",
					status: 1
				}) as never
		);

		const result = await service.run(
			config({ iterations: 3, maxBudgetUsd: 10 })
		);

		expect(result.iterations[0].costUnknown).toBeUndefined();
		expect(result.finalStatus).toBe('error');
	});

	it('counts the real cost of a non-zero exit that printed its result event', async () => {
		spawn.mockImplementation(spends(0.3, 2, 1));

		const result = await service.run(
			config({ iterations: 2, maxBudgetUsd: 5 })
		);

		expect(spawn).toHaveBeenCalledTimes(2);
		expect(result.iterations[0]).toMatchObject({
			status: 'error',
			costUsd: 0.3
		});
		expect(result.iterations[0].costUnknown).toBeUndefined();
		expect(result.totalCostUsd).toBeCloseTo(0.6);
	});

	it('counts nothing for a clean exit without a result event (older Claude Code) under a budget', async () => {
		spawn.mockImplementation(
			() => fakeClaude({ stdout: 'Did one task\n', status: 0 }) as never
		);

		const result = await service.run(
			config({ iterations: 3, maxBudgetUsd: 10 })
		);

		expect(spawn).toHaveBeenCalledTimes(3);
		expect(result.finalStatus).toBe('max_iterations');
		expect(result.iterations[0].costUsd).toBeUndefined();
		expect(result.iterations[0].costUnknown).toBeUndefined();
	});

	it("doesn't count a budget for a claude that never started", async () => {
		spawn.mockImplementation(
			() =>
				fakeClaude({
					error: Object.assign(new Error('spawn claude EACCES'), {
						code: 'EACCES'
					})
				}) as never
		);

		const result = await service.run(config({ maxBudgetUsd: 1 }));

		expect(result.iterations[0].costUsd).toBeUndefined();
		expect(result.iterations[0].costUnknown).toBeUndefined();
	});

	it('passes the caps through the Docker sandbox too', async () => {
		spawn.mockImplementation(spends(0.1, 1));

		await service.run(config({ sandbox: true, maxTurns: 9, maxBudgetUsd: 2 }));

		const args = argsOf(0);
		expect(spawn.mock.calls[0][0]).toBe('docker');
		const claudeArgs = args.slice(args.indexOf('--') + 1);
		expect(flag(claudeArgs, '--output-format')).toBe('stream-json');
		expect(flag(claudeArgs, '--max-turns')).toBe('9');
		expect(flag(claudeArgs, '--max-budget-usd')).toBe('2');
	});

	it('runs no cap flags without the options', async () => {
		spawn.mockImplementation(spends(0.1, 1));

		await service.run(config());

		expect(argsOf(0)).not.toContain('--max-turns');
		expect(argsOf(0)).not.toContain('--max-budget-usd');
	});
});

describe('parseLoopCaps', () => {
	it('takes whole turn counts and dollar amounts', () => {
		expect(parseLoopCaps({ maxTurns: '50', maxBudgetUsd: '$2.50' })).toEqual({
			maxTurns: 50,
			maxBudgetUsd: 2.5
		});
		expect(parseLoopCaps({})).toEqual({});
	});

	it.each(['0', '-1', '2.5', 'ten', ''])('refuses --max-turns %j', (value) => {
		expect(() => parseLoopCaps({ maxTurns: value })).toThrow('--max-turns');
	});

	it.each(['0', '0.001', '-5', '1e3', 'five', ''])(
		'refuses --max-budget-usd %j',
		(value) => {
			expect(() => parseLoopCaps({ maxBudgetUsd: value })).toThrow(
				'--max-budget-usd'
			);
		}
	);
});
