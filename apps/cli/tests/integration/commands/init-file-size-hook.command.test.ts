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

	it('writes .githooks/, adds the prepare script and lists both', () => {
		fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app"}\n');

		const result = spawnSync(
			'node',
			[getCliBinPath(), 'init', '--yes', '--no-claude', '--file-size-hook'],
			{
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
			}
		);

		expect(result.status).toBe(0);
		for (const name of ['check-file-size.mjs', 'install.mjs', 'pre-commit']) {
			expect(fs.existsSync(path.join(dir, '.githooks', name))).toBe(true);
		}
		expect(result.stdout).toMatch(/\.githooks\/\s+pre-commit check/);
		expect(result.stdout).toMatch(/package\.json\s+prepare turns the hook on/);
		expect(result.stderr).toBe('');
	});
});
