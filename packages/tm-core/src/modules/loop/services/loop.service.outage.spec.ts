/**
 * @fileoverview A usage limit, a rejected sign-in or an API outage stops the
 * run at once and blocks no task; other failures keep their three strikes,
 * with Claude's error text (#1280)
 */

import * as childProcess from 'node:child_process';
import * as fsPromises from 'node:fs/promises';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoopConfig } from '../types.js';
import { fakeClaude } from './fake-claude.js';
import { LoopService } from './loop.service.js';

vi.mock('node:child_process');
vi.mock('node:fs/promises');

const LIMIT = "You've hit your session limit · resets 3:45pm";
const config: LoopConfig = {
	prompt: 'default',
	iterations: 8,
	sleepSeconds: 0,
	progressFile: '/test/progress.txt'
};
const events = (...list: object[]) =>
	list.map((event) => `${JSON.stringify(event)}\n`).join('');
const limitHit = events(
	{
		type: 'assistant',
		message: { content: [{ type: 'text', text: LIMIT }] },
		error: 'rate_limit'
	},
	{
		type: 'result',
		subtype: 'success',
		is_error: true,
		api_error_status: 429,
		num_turns: 0,
		result: LIMIT
	}
);

describe('LoopService outages', () => {
	const spawn = vi.mocked(childProcess.spawn);
	const claude = (run: Parameters<typeof fakeClaude>[0]) =>
		spawn.mockImplementation(() => fakeClaude(run) as never);
	const blocked = new Set<string>();
	const blockTask = vi.fn(async (id: string) => {
		blocked.add(id);
	});
	const service = () =>
		new LoopService({
			projectRoot: '/p',
			findReadyTask: async () => ['1', '2'].find((id) => !blocked.has(id)),
			blockTask
		});

	beforeEach(() => {
		vi.clearAllMocks();
		blocked.clear();
		vi.mocked(fsPromises.mkdir).mockResolvedValue(undefined);
		vi.mocked(fsPromises.appendFile).mockResolvedValue(undefined);
	});

	it.each([
		['quiet', false],
		['verbose', true]
	])(
		'stops at the first one and blocks nothing (%s)',
		async (_name, verbose) => {
			claude({ stdout: limitHit, status: 1 });
			const onOutput = vi.fn();

			const result = await service().run({
				...config,
				verbose,
				callbacks: { onOutput, onError: vi.fn() }
			});

			expect(result).toMatchObject({
				totalIterations: 1,
				finalStatus: 'error',
				outage: 'limit',
				errorMessage: LIMIT
			});
			expect(result.setAside).toBeUndefined();
			expect(blockTask).not.toHaveBeenCalled();
			// On the iteration's status line; not printed twice
			expect(onOutput).not.toHaveBeenCalled();
		}
	);

	it.each([
		['quiet', false],
		['verbose', true]
	])(
		'stops on plain text from a Claude Code that failed (%s)',
		async (_name, verbose) => {
			claude({ stderr: 'API Error: 500 overloaded\n', status: 1 });

			const result = await service().run({
				...config,
				verbose,
				callbacks: { onError: vi.fn() }
			});

			expect(result).toMatchObject({
				totalIterations: 1,
				outage: 'unavailable',
				errorMessage: 'API Error: 500 overloaded'
			});
		}
	);

	it('goes on after a healthy session whose reply is about a limit', async () => {
		claude({
			stdout: events({
				type: 'result',
				subtype: 'success',
				is_error: false,
				result: LIMIT
			})
		});

		const result = await new LoopService({ projectRoot: '/p' }).run({
			...config,
			prompt: 'linting',
			iterations: 2
		});

		expect(result).toMatchObject({
			totalIterations: 2,
			finalStatus: 'max_iterations'
		});
		expect(result.outage).toBeUndefined();
	});

	it('gives any other failure three strikes and notes its text', async () => {
		let run = 0;
		spawn.mockImplementation(
			() => fakeClaude({ stderr: `Error: boom ${++run}\n`, status: 1 }) as never
		);

		const result = await service().run({
			...config,
			callbacks: { onError: vi.fn() }
		});

		expect(blockTask).toHaveBeenCalledExactlyOnceWith(
			'1',
			'stuck: 3 failed sessions in a row. Last error: Exit code 1: Error: boom 3',
			undefined
		);
		// The next task's text differs, but the same exit code still means a broken setup
		expect(result).toMatchObject({ totalIterations: 6, finalStatus: 'error' });
	});
});
