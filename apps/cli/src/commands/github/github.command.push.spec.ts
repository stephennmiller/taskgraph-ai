/**
 * @fileoverview GithubCommand push with a project board and warnings
 * (#1217, #1218); tm-core is mocked
 */

import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tm/core', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@tm/core')>();
	return { ...actual, createTmCore: vi.fn() };
});

vi.mock('../../utils/confirm.js', () => ({ confirm: vi.fn() }));

import { confirm as askConfirm } from '../../utils/confirm.js';
import { PLAN, RESULT } from './github.command.fixtures.js';
import { GithubCommand } from './github.command.js';

describe('GithubCommand push', () => {
	let logSpy: any;
	let github: Record<string, ReturnType<typeof vi.fn>>;
	let command: GithubCommand;
	const confirm = vi.mocked(askConfirm);

	const output = () =>
		logSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');

	beforeEach(() => {
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		github = {
			planPush: vi.fn().mockResolvedValue(PLAN),
			push: vi.fn().mockResolvedValue(RESULT())
		};
		command = new GithubCommand();
		(command as any).tmCore = { github: { ...github, trackerName: 'GitHub' } };
		confirm.mockResolvedValue(true);
		(command as any).isInteractive = () => true;
	});

	afterEach(() => {
		vi.clearAllMocks();
		logSpy.mockRestore();
	});

	it('runs the plan it showed, so GitHub is read once (#1218)', async () => {
		await (command as any).runPush({});

		expect(github.planPush).toHaveBeenCalledTimes(1);
		expect(github.push).toHaveBeenCalledWith(
			expect.objectContaining({ dryRun: false }),
			PLAN
		);
	});

	// #1218: the plan reads the board, so a board in step needs no prompt
	it('stops without asking when neither the issues nor the board change', async () => {
		github.planPush.mockResolvedValue({
			...PLAN,
			steps: [PLAN.steps[2]],
			orphans: [],
			projectBoard: true,
			project: { add: 0, status: 0, priority: 0 }
		});
		(command as any).isInteractive = () => false;

		await (command as any).runPush({});

		expect(confirm).not.toHaveBeenCalled();
		expect(output()).toContain('project board: up to date');
		expect(output()).toContain('GitHub is already up to date.');
	});

	it('keeps `project` in --json --yes output when nothing changes (#1218)', async () => {
		github.planPush.mockResolvedValue({
			...PLAN,
			steps: [PLAN.steps[2]],
			orphans: [],
			projectBoard: true,
			project: { add: 0, status: 0, priority: 0 }
		});
		github.push.mockResolvedValue(RESULT({ dryRun: true }));

		await (command as any).runPush({ yes: true, json: true });

		expect(JSON.parse(output()).project).toEqual({
			added: 0,
			updated: 0,
			synced: true
		});
	});

	describe('warnings (#1217)', () => {
		let errorSpy: any;
		const warned = RESULT({
			warnings: ['Project board not synced: no access']
		});

		beforeEach(() => {
			errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			process.exitCode = undefined;
			github.push.mockResolvedValue(warned);
		});

		afterEach(() => {
			errorSpy.mockRestore();
			process.exitCode = undefined;
		});

		const stderr = () =>
			stripVTControlCharacters(
				errorSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n')
			);

		it('prints them on stderr, not stdout, and exits 0', async () => {
			await (command as any).runPush({ yes: true });

			expect(stderr()).toBe('Warning: Project board not synced: no access');
			expect(output()).not.toContain('Warning');
			expect(process.exitCode).toBeUndefined();
		});

		it('exits 1 with --strict', async () => {
			await (command as any).runPush({ yes: true, strict: true });

			expect(process.exitCode).toBe(1);
		});

		it('exits 1 with --strict on a dry run, and keeps them in --json', async () => {
			github.push.mockResolvedValue({ ...warned, dryRun: true });

			await (command as any).runPush({
				dryRun: true,
				json: true,
				strict: true
			});

			expect(JSON.parse(output()).warnings).toEqual(warned.warnings);
			expect(stderr()).toBe('');
			expect(process.exitCode).toBe(1);
		});

		it('prints a plan warning once, above the question', async () => {
			github.planPush.mockResolvedValue({
				...PLAN,
				warnings: warned.warnings
			});

			await (command as any).runPush({});

			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(confirm).toHaveBeenCalled();
		});

		it('leaves the exit code alone with --strict and no warnings', async () => {
			github.push.mockResolvedValue(RESULT());

			await (command as any).runPush({ yes: true, strict: true });

			expect(process.exitCode).toBeUndefined();
		});
	});
});
