/**
 * @fileoverview Two Claude Code sessions on the built CLI (#1286): what one
 * started with set-status is left out of what the plugin's hooks show and log
 * for the other, until its Claude Code is gone.
 *
 * @integration
 */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTask, createTasksFile } from '@tm/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getCliBinPath } from '../../helpers/test-utils.js';

describe('two sessions in one project', () => {
	let testDir: string;
	let tasksPath: string;
	let claudeA: ChildProcess;

	const run = (args: string[], env: NodeJS.ProcessEnv, input = '') =>
		spawnSync(process.execPath, [getCliBinPath(), ...args], {
			cwd: testDir,
			encoding: 'utf8',
			timeout: 30000,
			input,
			env: {
				...process.env,
				TASKGRAPH_SKIP_AUTO_UPDATE: '1',
				TASKGRAPH_SESSION_ID: '',
				FORCE_COLOR: '0',
				...env
			}
		});
	const a = () => ({
		CLAUDE_CODE_SESSION_ID: 'a',
		CLAUDE_PID: String(claudeA.pid)
	});
	const b = { CLAUDE_CODE_SESSION_ID: 'b', CLAUDE_PID: String(process.pid) };
	const person = { CLAUDE_CODE_SESSION_ID: '', CLAUDE_PID: '' };

	beforeEach(() => {
		testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-sessions-'));
		const tasksDir = path.join(testDir, '.taskgraph', 'tasks');
		fs.mkdirSync(tasksDir, { recursive: true });
		tasksPath = path.join(tasksDir, 'tasks.json');
		fs.writeFileSync(
			path.join(testDir, '.taskgraph', 'config.json'),
			JSON.stringify({ models: {}, global: {} })
		);
		fs.writeFileSync(
			tasksPath,
			JSON.stringify(
				createTasksFile({
					tasks: [
						createTask({
							id: 1,
							title: 'Build the login API',
							acceptanceCriteria: [{ text: 'Returns 401', checked: false }]
						})
					]
				})
			)
		);
		claudeA = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
	});

	afterEach(() => {
		claudeA.kill();
		fs.rmSync(testDir, { recursive: true, force: true });
	});

	it("keeps one session's task from the other until it ends", async () => {
		expect(run(['set-status', '1', 'in-progress'], a()).status).toBe(0);

		const again = run(['set-status', '1', 'in-progress'], b);
		expect(again.status).toBe(0);
		expect(again.stdout).toContain('a is working on task 1 (claimed ');
		expect(again.stdout).toContain(
			'taskgraph set-status 1 in-progress --force'
		);

		expect(run(['prime', '--current'], b).stdout).toBe('');
		expect(run(['prime', '--unmet-criteria'], b).stdout).toBe('');
		expect(run(['prime', '--current'], a()).stdout).toContain('Build the');
		expect(run(['prime', '--current'], person).stdout).toContain('Build the');
		const todos = JSON.stringify({
			session_id: 'b',
			tool_name: 'TodoWrite',
			tool_input: { todos: [{ content: 'Fix typo', status: 'completed' }] }
		});
		run(['log-todos'], b, todos);
		expect(fs.readFileSync(tasksPath, 'utf8')).not.toContain('Fix typo');

		const gone = new Promise((resolve) => claudeA.once('exit', resolve));
		claudeA.kill();
		await gone;

		expect(run(['prime', '--current'], b).stdout).toContain('Build the');
		run(['log-todos'], b, todos);
		expect(fs.readFileSync(tasksPath, 'utf8')).toContain('Fix typo');
	}, 120000);

	it('keeps the task with a resumed session, which has a new process', async () => {
		run(['next', '--claim'], a());
		const gone = new Promise((resolve) => claudeA.once('exit', resolve));
		claudeA.kill();
		await gone;
		claudeA = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);

		expect(run(['prime', '--current'], a()).stdout).toContain('Build the');

		expect(run(['next', '--claim'], b).stdout).toContain('Nothing ready');
		expect(run(['prime', '--current'], b).stdout).toBe('');
	}, 120000);
});
