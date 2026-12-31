/**
 * @fileoverview A loop approved through the trust file stops before the next
 * iteration once parse-prd or github import withdraws that approval mid-run,
 * and keeps it for the task changes the run made itself
 */

import * as childProcess from 'node:child_process';
import fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	isLoopTrusted,
	isProgressApproved,
	isPromptApproved,
	trustLoop,
	untrustLoop
} from '../loop-trust.js';
import type { LoopConfig } from '../types.js';
import { fakeClaude } from './fake-claude.js';
import { LoopService } from './loop.service.js';

vi.mock('node:child_process');
vi.mock('node:fs/promises');

const config: LoopConfig = {
	prompt: 'default',
	iterations: 3,
	sleepSeconds: 0,
	progressFile: '/test/progress.txt'
};

describe('LoopService trust', () => {
	const spawn = vi.mocked(childProcess.spawn);
	let home: string;
	let project: string;

	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(fsPromises.mkdir).mockResolvedValue(undefined);
		vi.mocked(fsPromises.appendFile).mockResolvedValue(undefined);
		home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-loop-')));
		project = path.join(home, 'project');
		fs.mkdirSync(project);
		vi.stubEnv('HOME', home);
		trustLoop(project, home);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		fs.rmSync(home, { recursive: true, force: true });
	});

	it('stops before the next iteration when tasks were added during the run', async () => {
		spawn.mockImplementation(() => {
			untrustLoop(project, home);
			return fakeClaude({ stdout: 'Imported the issues' }) as never;
		});

		const result = await new LoopService({ projectRoot: project }).run(config);

		expect(spawn).toHaveBeenCalledTimes(1);
		expect(result.finalStatus).toBe('error');
		expect(result.errorMessage).toMatch(/loop again/);
	});

	it('runs every iteration while the approval stands', async () => {
		spawn.mockImplementation(() => fakeClaude({ stdout: 'Done' }) as never);

		const result = await new LoopService({ projectRoot: project }).run(config);

		expect(spawn).toHaveBeenCalledTimes(3);
		expect(result.finalStatus).toBe('max_iterations');
	});

	it('keeps the approval for the task changes the run made', async () => {
		spawn.mockImplementation(() => {
			const dir = path.join(project, '.taskgraph', 'tasks');
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				path.join(dir, 'tasks.json'),
				JSON.stringify({ master: { tasks: [{ id: '1', details: 'note' }] } })
			);
			return fakeClaude({ stdout: 'Done' }) as never;
		});

		await new LoopService({ projectRoot: project }).run({
			...config,
			iterations: 1
		});

		expect(isLoopTrusted(project, home)).toBe(true);
	});

	describe('progress file', () => {
		const file = '.taskgraph/progress.txt';
		const full = () => path.join(project, file);
		const run = (fields: Partial<LoopConfig> = {}) =>
			new LoopService({ projectRoot: project }).run({
				...config,
				prompt: 'tdd',
				iterations: 1,
				progressFile: full(),
				...fields
			});

		beforeEach(() => {
			fs.mkdirSync(path.join(project, '.taskgraph'));
			vi.mocked(fsPromises.appendFile).mockImplementation(async (to, text) =>
				fs.appendFileSync(String(to), String(text))
			);
			spawn.mockImplementation(() => {
				fs.appendFileSync(full(), 'note from the session\n');
				return fakeClaude({ stdout: 'Done' }) as never;
			});
			fs.writeFileSync(full(), 'old notes\n');
			trustLoop(project, home);
		});

		it("stays approved after the run's own writes", async () => {
			await run();

			expect(fs.readFileSync(full(), 'utf8')).toContain('# Loop Complete');
			expect(isProgressApproved(project, file, home)).toBe(true);
			expect(isLoopTrusted(project, home)).toBe(true);
		});

		it('stays approved when a run finds nothing to do', async () => {
			await new LoopService({
				projectRoot: project,
				taskStatuses: async () => new Map([['1', 'done']]),
				whyNothingReady: async () => ({ reason: 'complete' })
			}).run({ ...config, progressFile: full() });

			expect(spawn).not.toHaveBeenCalled();
			expect(isProgressApproved(project, file, home)).toBe(true);
		});

		it('is not approved after an outside change, nor by a later run that does not attach it', async () => {
			fs.appendFileSync(full(), 'from a pull\n');
			expect(isProgressApproved(project, file, home)).toBe(false);

			await run({ prompt: 'default' });

			expect(isLoopTrusted(project, home)).toBe(true);
			expect(isProgressApproved(project, file, home)).toBe(false);
		});

		it('is not approved by a sandboxed run', async () => {
			await run({ sandbox: true });

			expect(isProgressApproved(project, file, home)).toBe(false);
		});

		it('is approved while missing or empty, and per file', () => {
			expect(isProgressApproved(project, 'other.txt', home)).toBe(true);
			fs.writeFileSync(path.join(project, 'other.txt'), 'x');
			expect(isProgressApproved(project, 'other.txt', home)).toBe(false);
			trustLoop(project, home, { progressFile: 'other.txt' });
			expect(isProgressApproved(project, 'other.txt', home)).toBe(true);
			expect(isProgressApproved(project, file, home)).toBe(true);
		});
	});

	it('rolls a custom prompt forward only when it was approved at the start', async () => {
		const prompt = path.join(project, 'fix.md');
		fs.writeFileSync(prompt, 'Fix one bug');
		vi.mocked(fsPromises.readFile).mockResolvedValue('Fix one bug');
		spawn.mockImplementation(() => {
			fs.appendFileSync(prompt, ' and note it');
			return fakeClaude({ stdout: 'Done' }) as never;
		});
		const run = () =>
			new LoopService({ projectRoot: project }).run({
				...config,
				prompt,
				iterations: 1
			});

		await run();
		expect(isPromptApproved(project, { prompt }, home)).toBe(false);

		trustLoop(project, home, { prompt });
		await run();
		expect(isPromptApproved(project, { prompt }, home)).toBe(true);
	});
});
