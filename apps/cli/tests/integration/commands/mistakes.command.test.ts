/**
 * @fileoverview What the built CLI says when a user slips: a status word it
 * doesn't store, `-p high`, a failed `--json` run, a done over open work.
 *
 * @integration
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTask, createTasksFile } from '@tm/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getCliBinPath } from '../../helpers/test-utils.js';

describe('common mistakes', () => {
	let dir: string;
	let tasksFile: string;

	const run = (...args: string[]) =>
		spawnSync('node', [getCliBinPath(), ...args], {
			cwd: dir,
			encoding: 'utf8',
			input: '',
			timeout: 30000,
			env: {
				...process.env,
				HOME: dir,
				FORCE_COLOR: '0',
				COLUMNS: '80',
				TASKGRAPH_SKIP_AUTO_UPDATE: '1'
			}
		});

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-mistakes-'));
		tasksFile = path.join(dir, '.taskgraph', 'tasks', 'tasks.json');
		fs.mkdirSync(path.dirname(tasksFile), { recursive: true });
		fs.writeFileSync(path.join(dir, '.taskgraph', 'config.json'), '{}');
		fs.writeFileSync(
			tasksFile,
			JSON.stringify(
				createTasksFile({
					tasks: [
						createTask({ id: 1, title: 'One', status: 'pending' }),
						createTask({
							id: 2,
							title: 'Two',
							status: 'pending',
							dependencies: ['1']
						})
					]
				})
			)
		);
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('takes `completed` as done, and says what is still open', () => {
		const { stdout, status } = run('set-status', '2', 'completed');

		expect(status).toBe(0);
		expect(stdout).toContain('→ ✓ done');
		expect(stdout).toContain(
			'Task 2 is done, but its dependency 1 is still open'
		);
	});

	it('gives the open work in JSON', () => {
		const { stdout } = run('set-status', '2', 'done', '--json');

		expect(JSON.parse(stdout).unfinished).toEqual([
			{ taskId: '2', dependencies: ['1'], subtasks: [] }
		]);
	});

	it('explains -p high on a command that has --priority', () => {
		expect(run('update', '1', '-p', 'high').stderr).toContain(
			'-p means --project; write --priority high in full'
		);
	});

	it('prints a failed --json run as JSON, once, with the text on stderr', () => {
		const { stdout, stderr, status } = run('why', '99', '--json');

		expect(status).toBe(1);
		expect(JSON.parse(stdout)).toEqual({
			schemaVersion: 3,
			success: false,
			error: 'Task 99 not found',
			hint: 'Run `taskgraph list` to see task IDs'
		});
		expect(stderr).toContain('✗ Task 99 not found');
	});

	it('leaves stdout empty when a text run fails', () => {
		expect(run('why', '99').stdout).toBe('');
	});

	it('names a merge conflict in tasks.json and how to redo it', () => {
		fs.writeFileSync(tasksFile, '{\n<<<<<<< HEAD\n=======\n>>>>>>> x\n}');

		const { stderr } = run('list');

		expect(stderr).toContain('has a git merge conflict (line 2)');
		expect(stderr).toContain('taskgraph init --merge-driver');
	});

	it('offers the merge driver once in a fresh clone, also with --project', () => {
		spawnSync('git', ['init', '-q'], { cwd: dir });
		fs.writeFileSync(
			path.join(dir, '.gitattributes'),
			'.taskgraph/tasks/tasks.json merge=taskgraph\n'
		);
		const offer = 'Run taskgraph init --merge-driver once';
		const note = () =>
			spawnSync('node', [getCliBinPath(), 'note', '1', 'hi', '-p', dir], {
				cwd: os.tmpdir(),
				encoding: 'utf8',
				input: '',
				timeout: 30000,
				env: { ...process.env, HOME: dir, FORCE_COLOR: '0' }
			}).stdout;

		expect(run('set-status', '1', 'done', '--json').stdout).not.toContain(
			offer
		);
		expect(run('list').stdout).not.toContain(offer);
		expect(note()).toContain(offer);
		expect(note()).not.toContain(offer);
	});
});
