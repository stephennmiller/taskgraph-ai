/**
 * @fileoverview `init` and `go` stop inside another project and in the home
 * folder, before they write anything (#1287). Run against the built CLI.
 *
 * @integration
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getCliBinPath } from '../../helpers/test-utils.js';

describe('init in a folder that should not get a project', () => {
	let base: string;
	let home: string;
	let deep: string;

	const run = (cwd: string, ...args: string[]) =>
		spawnSync(process.execPath, [getCliBinPath(), ...args], {
			cwd,
			encoding: 'utf8',
			input: '',
			timeout: 60000,
			env: {
				...process.env,
				HOME: home,
				FORCE_COLOR: '0',
				TASKGRAPH_PROJECT_ROOT: '',
				TASKGRAPH_SKIP_AUTO_UPDATE: '1'
			}
		});

	beforeEach(() => {
		base = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), 'tm-init-folder-'))
		);
		home = path.join(base, 'home');
		deep = path.join(home, 'app/a/deep');
		fs.mkdirSync(deep, { recursive: true });
		expect(run(path.join(home, 'app'), 'init', '--yes').status).toBe(0);
	});

	afterEach(() => {
		fs.rmSync(base, { recursive: true, force: true });
	});

	it.each([
		['--yes', ['--yes']],
		['no terminal', []],
		['--from-taskmaster', ['--from-taskmaster', '--yes']],
		['--dry-run', ['--dry-run', '--yes']]
	])('names the parent project and exits 1 (%s)', (_, args) => {
		const result = run(deep, 'init', ...args);

		expect(result.status).toBe(1);
		expect(result.stderr).toContain(
			'✗ This folder is inside the TaskGraph project at ~/app'
		);
		// Not a whole command: that would drop --from-taskmaster and the rest
		expect(result.stderr).toContain('add --separate to this command');
		for (const line of result.stderr.split('\n')) {
			expect(line.length).toBeLessThanOrEqual(80);
		}
		expect(fs.readdirSync(deep)).toEqual([]);
	});

	it('makes a separate project with --separate, and runs again without it', () => {
		expect(run(deep, 'init', '--separate', '--yes').status).toBe(0);
		expect(fs.existsSync(path.join(deep, '.taskgraph/config.json'))).toBe(true);

		const again = run(deep, 'init', '--yes');
		expect(again.status).toBe(0);
		expect(again.stdout).toContain('already set up');
	});

	it('keeps --separate in the hint when it needs an answer about Git', () => {
		const result = run(deep, 'init', '--separate');

		expect(result.status).toBe(1);
		expect(result.stderr).toContain('Run taskgraph init --separate --yes');
		for (const line of result.stderr.split('\n')) {
			expect(line.length).toBeLessThanOrEqual(80);
		}
	});

	it('refuses the home folder, even with --separate', () => {
		const result = run(home, 'init', '--yes', '--separate');

		expect(result.status).toBe(1);
		expect(result.stderr).toContain('✗ This is your home folder');
		expect(fs.readdirSync(home)).toEqual(['app']);
	});

	it('go in a package without a project stops before it asks about loop or plans anything', () => {
		// Without a package.json here, go works on the parent project
		fs.writeFileSync(path.join(deep, 'package.json'), '{}');
		const prd = path.join(base, 'prd.md');
		fs.writeFileSync(prd, '# App\n');

		const result = run(deep, 'go', prd);

		expect(result.status).toBe(1);
		expect(result.stderr).toContain('inside the TaskGraph project at ~/app');
		expect(result.stderr).toContain('run taskgraph init --separate first');
		expect(result.stderr).not.toContain('--trust');
		expect(fs.readdirSync(deep)).toEqual(['package.json']);
	});
});
