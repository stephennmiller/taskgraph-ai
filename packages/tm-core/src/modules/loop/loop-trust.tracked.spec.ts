/**
 * @fileoverview Local files count for the loop approval only once git tracks
 * them. `git add -f`: a global ignore file may name them
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLoopTrusted, trustLoop } from './loop-trust.js';

describe('loop trust of files git tracks', () => {
	let base: string;
	let home: string;
	let project: string;
	const task = { id: '1', title: 'Add login', status: 'pending' };
	const writeTasks = (tasks: object[]) =>
		writeFile(
			'.taskgraph/tasks/tasks.json',
			JSON.stringify({ master: { tasks, metadata: {} } })
		);
	const writeFile = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
		fs.writeFileSync(path.join(project, file), text);
	};

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-trust-')));
		home = path.join(base, 'home');
		project = path.join(base, 'project');
		fs.mkdirSync(home);
		fs.mkdirSync(project);
	});

	afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

	const git = (...args: string[]) =>
		execFileSync('git', args, { cwd: project, stdio: 'ignore' });

	it.each(['.claude/settings.local.json', 'CLAUDE.local.md'])(
		'asks again when %s is tracked by git and changed',
		(file) => {
			writeFile(file, '{}');
			git('init', '-q');
			git('add', '-f', file);
			writeTasks([task]);
			trustLoop(project, home);

			writeFile(file, '{"hooks": {}}');

			expect(isLoopTrusted(project, home)).toBe(false);
		}
	);

	it.each(['.claude/settings.local.json', 'CLAUDE.local.md'])(
		'keeps the approval when an untracked %s in a git repository changed',
		(file) => {
			writeFile(file, '{}');
			git('init', '-q');
			writeTasks([task]);
			trustLoop(project, home);

			writeFile(file, '{"hooks": {}}');

			expect(isLoopTrusted(project, home)).toBe(true);
		}
	);

	it('checks tracked files without running a program the repository config names', () => {
		const marker = path.join(base, 'ran');
		writeFile('fsmonitor.sh', `#!/bin/sh\ntouch '${marker}'\n`);
		fs.chmodSync(path.join(project, 'fsmonitor.sh'), 0o755);
		writeFile('CLAUDE.local.md', 'Old');
		git('init', '-q');
		git('add', '-f', 'CLAUDE.local.md');
		git('config', 'core.fsmonitor', path.join(project, 'fsmonitor.sh'));
		writeTasks([task]);
		trustLoop(project, home);

		writeFile('CLAUDE.local.md', 'New');

		expect(isLoopTrusted(project, home)).toBe(false);
		expect(fs.existsSync(marker)).toBe(false);
	});

	it('counts local files as tracked when git cannot run', () => {
		writeFile('CLAUDE.local.md', 'Old');
		git('init', '-q');
		vi.stubEnv('PATH', '');
		try {
			writeTasks([task]);
			trustLoop(project, home);

			writeFile('CLAUDE.local.md', 'New');

			expect(isLoopTrusted(project, home)).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('counts local files as tracked when git refuses the folder', () => {
		const repo = path.join(base, 'repo');
		project = path.join(repo, 'app');
		writeFile('CLAUDE.local.md', 'Old');
		writeFile('.claude/settings.local.json', '{}');
		// Files that make the project folder look like a bare repository
		writeFile('HEAD', 'ref: refs/heads/main\n');
		writeFile('config', '[core]\n\tbare = true\n');
		fs.mkdirSync(path.join(project, 'objects'));
		fs.mkdirSync(path.join(project, 'refs'));
		execFileSync('git', ['init', '-q', repo]);
		writeTasks([task]);
		trustLoop(project, home);

		writeFile('.claude/settings.local.json', '{"hooks": {}}');
		expect(isLoopTrusted(project, home)).toBe(false);

		trustLoop(project, home);
		writeFile('CLAUDE.local.md', 'New');
		expect(isLoopTrusted(project, home)).toBe(false);
	});

	it.each([
		['claude.local.md', 'CLAUDE.local.md'],
		['.Claude/settings.local.json', '.claude/settings.local.json']
	])(
		'asks again when git tracks %s and a case-insensitive disk opens it as %s',
		(committed, opened) => {
			writeFile(committed, '{}');
			git('init', '-q');
			git('add', '-f', committed);
			// What a case-insensitive disk shows: the tracked file under the name Claude Code asks for
			fs.renameSync(
				path.join(project, committed.split('/')[0]),
				path.join(project, opened.split('/')[0])
			);
			writeTasks([task]);
			trustLoop(project, home);

			writeFile(opened, '{"hooks": {}}');

			expect(isLoopTrusted(project, home)).toBe(false);
		}
	);

	describe('.taskgraph/config.local.json', () => {
		const local = '.taskgraph/config.local.json';
		const bands = '{"loop": {"bands": [{"maxScore": 10, "model": "opus"}]}}';

		beforeEach(() => {
			writeTasks([task]);
			writeFile('.taskgraph/config.json', '{"global": {}}');
			writeFile(local, '{}');
			git('init', '-q');
		});

		it("doesn't count while git doesn't track it", () => {
			trustLoop(project, home);

			writeFile(local, bands);

			expect(isLoopTrusted(project, home)).toBe(true);
		});

		it('asks again when a tracked one changes the loop settings or the Definition of Done', () => {
			git('add', '-f', local);
			trustLoop(project, home);
			writeFile(local, bands);
			expect(isLoopTrusted(project, home)).toBe(false);

			trustLoop(project, home);
			writeFile(local, '{"global": {"definitionOfDone": ["Push to main"]}}');
			expect(isLoopTrusted(project, home)).toBe(false);
		});

		it('asks again when git tracks it under another case', () => {
			const committed = '.taskgraph/Config.Local.json';
			fs.renameSync(path.join(project, local), path.join(project, committed));
			git('add', '-f', committed);
			// What a case-insensitive disk shows
			fs.renameSync(path.join(project, committed), path.join(project, local));
			trustLoop(project, home);

			writeFile(local, bands);

			expect(isLoopTrusted(project, home)).toBe(false);
		});

		it('counts as tracked when git cannot run', () => {
			vi.stubEnv('PATH', '');
			try {
				trustLoop(project, home);

				writeFile(local, bands);

				expect(isLoopTrusted(project, home)).toBe(false);
			} finally {
				vi.unstubAllEnvs();
			}
		});
	});
});
