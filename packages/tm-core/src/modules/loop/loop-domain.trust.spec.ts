/**
 * @fileoverview What an approval covers besides the tasks: the progress
 * file and a custom prompt file
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigManager } from '../config/managers/config-manager.js';
import type { TasksDomain } from '../tasks/tasks-domain.js';
import { LoopDomain } from './loop-domain.js';
import { trustLoop } from './loop-trust.js';

describe('LoopDomain trust', () => {
	let home: string;
	let project: string;
	let domain: LoopDomain;
	const writeTasks = (details: string) => {
		const dir = path.join(project, '.taskgraph', 'tasks');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, 'tasks.json'),
			JSON.stringify({ master: { tasks: [{ id: '1', details }] } })
		);
	};
	beforeEach(() => {
		home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-par-')));
		project = path.join(home, 'project');
		fs.mkdirSync(project);
		vi.stubEnv('HOME', home);
		writeTasks('Use the session store');
		trustLoop(project, home);
		domain = new LoopDomain(
			{
				getProjectRoot: () => project,
				getConfig: () => ({})
			} as unknown as ConfigManager,
			{} as TasksDomain
		);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		fs.rmSync(home, { recursive: true, force: true });
	});

	it('checks the progress file only for a prompt that attaches it', async () => {
		fs.writeFileSync(path.join(project, '.taskgraph/progress.txt'), 'notes');

		expect(domain.isTrusted()).toBe(true);
		expect(domain.isTrusted({ prompt: 'default' })).toBe(true);
		expect(domain.isTrusted({ prompt: 'tdd' })).toBe(false);
		await expect(domain.run({ prompt: 'tdd' })).rejects.toThrow(/Approve it/);
		domain.trust();
		expect(domain.isTrusted({ prompt: 'tdd' })).toBe(true);
	});

	it('refuses a run whose custom prompt file changed since the approval', async () => {
		const prompt = path.join(project, 'fix.md');
		fs.writeFileSync(prompt, 'Fix one bug');
		expect(domain.isTrusted({ prompt })).toBe(false);
		domain.trust({ prompt });
		expect(domain.isTrusted({ prompt })).toBe(true);

		fs.writeFileSync(prompt, 'From a pull');

		await expect(domain.run({ prompt })).rejects.toThrow(/Approve it/);
	});
});
