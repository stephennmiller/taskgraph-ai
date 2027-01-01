/**
 * @fileoverview `init --file-size-hook` against the built CLI: the hook's
 * templates ship in dist/assets/githooks/ and the summary lists them
 *
 * @integration
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getCliBinPath } from '../../helpers/test-utils.js';

describe('init --file-size-hook', () => {
	let dir: string;
	let home: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-init-hook-'));
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-init-hook-home-'));
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(home, { recursive: true, force: true });
	});

	const init = (...args: string[]) =>
		spawnSync('node', [getCliBinPath(), 'init', '--no-claude', ...args], {
			cwd: dir,
			encoding: 'utf8',
			input: '',
			timeout: 60000,
			env: {
				...process.env,
				HOME: home,
				FORCE_COLOR: '0',
				COLUMNS: '80',
				TASKGRAPH_SKIP_AUTO_UPDATE: '1'
			}
		});

	it('writes .githooks/, adds the prepare script and lists both', () => {
		fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app"}\n');

		const result = init('--yes', '--file-size-hook');

		expect(result.status).toBe(0);
		for (const name of ['check-file-size.mjs', 'install.mjs', 'pre-commit']) {
			expect(fs.existsSync(path.join(dir, '.githooks', name))).toBe(true);
		}
		expect(result.stdout).toMatch(/\.githooks\/\s+pre-commit check/);
		expect(result.stdout).toMatch(/package\.json\s+prepare turns the hook on/);
		expect(result.stderr).toBe('');
	});

	it('needs no terminal once an earlier init chose where tasks go', () => {
		expect(init('--file-size-hook').stderr).toContain(
			'taskgraph init --file-size-hook --yes'
		);
		expect(init('--no-git-tasks').status).toBe(0);
		const gitignore = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');

		const result = init('--file-size-hook');

		expect(result.stderr).toBe('');
		expect(result.status).toBe(0);
		expect(fs.existsSync(path.join(dir, '.githooks', 'pre-commit'))).toBe(true);
		expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8')).toBe(
			gitignore
		);
	});

	it('previews with --dry-run without a terminal, writing nothing', () => {
		const result = init('--dry-run');

		expect(result.stderr).toBe('');
		expect(result.status).toBe(0);
		expect(result.stdout).toContain('keep tasks in Git');
		expect(fs.readdirSync(dir)).toEqual([]);
	});
});
