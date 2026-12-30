/**
 * @fileoverview `loop --parallel --container --merge` against a real git
 * repository, with docker replaced by a script that commits work.txt and
 * the files in FAKE_FILES (a JSON object) and marks the task for review
 *
 * @integration
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTmCore, type TmCore } from '../../../src/index.js';
import { isLoopTrusted } from '../../../src/modules/loop/loop-trust.js';

const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'container') process.exit(1);
if (args[0] !== 'run') process.exit(0);
const cwd = args[args.indexOf('--workdir') + 1];
const state = args.find((a) => a.startsWith('TASKGRAPH_PROJECT_ROOT=')).split('=')[1];
const files = { 'work.txt': 'done', ...JSON.parse(process.env.FAKE_FILES || '{}') };
for (const [name, text] of Object.entries(files)) {
	fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
	fs.writeFileSync(path.join(cwd, name), text);
}
execFileSync('git', ['add', '-A'], { cwd });
execFileSync('git', ['commit', '-qm', 'work'], { cwd });
const file = path.join(state, '.taskgraph/tasks/tasks.json');
fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('in-progress', 'review'));
// The user commits a rename while the container works
if (process.env.FAKE_HOST_RENAME) {
	const [cwd, from, to] = JSON.parse(process.env.FAKE_HOST_RENAME);
	execFileSync('git', ['mv', from, to], { cwd });
	execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'move'], { cwd });
}
// Stands in for a change to the project that the file check missed
if (process.env.FAKE_HOST_FILE) fs.writeFileSync(process.env.FAKE_HOST_FILE, 'new');
`;

const EVENTS = [
	'post-merge',
	'post-checkout',
	'pre-merge-commit',
	'commit-msg',
	'reference-transaction',
	'post-index-change'
];

describe('loop --parallel --container --merge', () => {
	let base: string;
	let root: string;
	let tmCore: TmCore;
	const git = (...args: string[]) =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	const write = (name: string, text: string) => {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text, { mode: 0o755 });
	};
	const hookRan = () => fs.existsSync(path.join(base, 'hook-ran'));
	const status = async () => (await tmCore.tasks.get('1')).task?.status;
	const run = () =>
		tmCore.loop.runParallel({
			parallel: 1,
			merge: true,
			claimant: 'tester',
			container: { runtime: path.join(base, 'docker') }
		});

	beforeEach(async () => {
		base = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), 'tm-container-merge-'))
		);
		root = path.join(base, 'repo');
		fs.mkdirSync(root);
		fs.writeFileSync(path.join(base, 'docker'), FAKE_DOCKER, { mode: 0o755 });
		vi.stubEnv('HOME', base);
		vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'test-token');
		const task = { id: '1', title: 'One', description: '', status: 'pending' };
		write(
			'.taskgraph/tasks/tasks.json',
			JSON.stringify({
				master: {
					tasks: [{ ...task, dependencies: [], subtasks: [] }],
					metadata: {}
				}
			})
		);
		write('.taskgraph/config.json', '{}');
		// The project's own hooks, for every event the run could set off
		for (const event of EVENTS) {
			write(
				`.githooks/${event}`,
				`#!/bin/sh\ntouch '${path.join(base, 'hook-ran')}'\n`
			);
		}
		git('init', '-q', '-b', 'main');
		git('config', 'user.email', 'test@example.com');
		git('config', 'user.name', 'Test');
		git('config', 'commit.gpgsign', 'false');
		git('add', '.');
		git('commit', '-q', '-m', 'init');
		git('config', 'core.hooksPath', '.githooks');
		tmCore = await createTmCore({ projectPath: root });
		tmCore.loop.trust();
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await tmCore?.close();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it('merges a branch without running a hook, and keeps the approval', async () => {
		const result = await run();

		expect(result.tasks[0]).toMatchObject({ outcome: 'merged' });
		expect(fs.existsSync(path.join(root, 'work.txt'))).toBe(true);
		expect(await status()).toBe('done');
		expect(hookRan()).toBe(false);
		expect(isLoopTrusted(root)).toBe(true);
	});

	it('leaves a branch that changes hooks or instructions in review', async () => {
		vi.stubEnv(
			'FAKE_FILES',
			JSON.stringify({
				'.githooks/post-merge': '#!/bin/sh\n',
				'CLAUDE.md': 'x'
			})
		);

		const result = await run();

		expect(result.unmergedIds).toEqual(['1']);
		expect(result.tasks[0]).toMatchObject({
			outcome: 'unmerged',
			reviewFiles: ['.githooks/post-merge', 'CLAUDE.md']
		});
		expect(await status()).toBe('review');
		expect(fs.existsSync(path.join(root, 'work.txt'))).toBe(false);
		expect(git('log', '--format=%s', '-1', 'taskgraph/task-1')).toBe('work');
		expect(hookRan()).toBe(false);
	});

	it('asks again when the instructions changed during the run', async () => {
		vi.stubEnv('FAKE_HOST_FILE', path.join(root, 'CLAUDE.md'));

		const result = await run();

		expect(result.tasks[0]).toMatchObject({ outcome: 'merged' });
		expect(isLoopTrusted(root)).toBe(false);
	});

	it('puts no change in a file the branch itself did not change', async () => {
		const text = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join('');
		write('notes.md', text);
		git('add', '.');
		git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'notes');
		vi.stubEnv('FAKE_FILES', JSON.stringify({ 'notes.md': `${text}more\n` }));
		vi.stubEnv(
			'FAKE_HOST_RENAME',
			JSON.stringify([root, 'notes.md', 'CLAUDE.md'])
		);

		await run();

		expect(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8')).toBe(text);
	});
});
