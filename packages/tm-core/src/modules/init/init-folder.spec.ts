/**
 * @fileoverview Which folders init stops in (#1287), on real folders under a
 * temp HOME
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findInitFolderIssue } from './init-folder.js';

describe('findInitFolderIssue', () => {
	let base: string;
	let home: string;

	const folder = (...parts: string[]) => {
		const dir = path.join(base, ...parts);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	};
	const project = (...parts: string[]) => {
		const dir = folder(...parts);
		fs.mkdirSync(path.join(dir, '.taskgraph'), { recursive: true });
		fs.writeFileSync(path.join(dir, '.taskgraph/config.json'), '{}');
		return dir;
	};
	const setHome = (dir: string) => {
		vi.stubEnv('HOME', dir);
		vi.stubEnv('USERPROFILE', dir);
	};

	beforeEach(() => {
		base = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), 'tm-init-folder-'))
		);
		home = folder('home');
		setHome(home);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it('names the project a folder above holds, however far up', () => {
		const root = project('home', 'app');

		expect(findInitFolderIssue(folder('home', 'app', 'a', 'deep'))).toEqual({
			reason: 'inside-project',
			project: root
		});
	});

	it('names the nearest of two', () => {
		project('app');
		const inner = project('app', 'packages', 'api');

		expect(findInitFolderIssue(folder('app/packages/api/src'))).toEqual({
			reason: 'inside-project',
			project: inner
		});
	});

	it('looks past a package.json, where findProjectRoot stops', () => {
		const root = project('app');
		fs.mkdirSync(path.join(root, '.git'));
		const pkg = folder('app', 'packages', 'api');
		fs.writeFileSync(path.join(pkg, 'package.json'), '{}');

		expect(findInitFolderIssue(pkg)).toEqual({
			reason: 'inside-project',
			project: root
		});
	});

	it('leaves a repository inside a project alone', () => {
		project('app');
		folder('app', 'vendor', 'lib', '.git');

		expect(findInitFolderIssue(folder('app/vendor/lib'))).toBeUndefined();
		expect(findInitFolderIssue(folder('app/vendor/lib/src'))).toBeUndefined();
	});

	it('allows a folder with no project above, and an empty .taskgraph above', () => {
		folder('code', '.taskgraph');

		expect(findInitFolderIssue(folder('code', 'new'))).toBeUndefined();
	});

	it('refuses the home folder and the filesystem root', () => {
		expect(findInitFolderIssue(home)).toEqual({ reason: 'home' });
		expect(findInitFolderIssue(path.parse(base).root)).toEqual({
			reason: 'filesystem-root'
		});
	});

	it('allows a project under a home folder that holds one', () => {
		project('home');

		expect(findInitFolderIssue(folder('home', 'app'))).toBeUndefined();
	});

	it('allows a second run in a project, also in one inside another', () => {
		expect(findInitFolderIssue(project('home'))).toBeUndefined();
		project('app');
		expect(findInitFolderIssue(project('app', 'pkg'))).toBeUndefined();
	});

	it('follows symlinks to the home folder and into a project', () => {
		const root = project('app');
		folder('app', 'src');
		const homeLink = path.join(base, 'home-link');
		const srcLink = path.join(base, 'src-link');
		fs.symlinkSync(home, homeLink, 'junction');
		fs.symlinkSync(path.join(root, 'src'), srcLink, 'junction');

		expect(findInitFolderIssue(homeLink)).toEqual({ reason: 'home' });
		expect(findInitFolderIssue(srcLink)).toEqual({
			reason: 'inside-project',
			project: root
		});
		setHome(homeLink);
		expect(findInitFolderIssue(home)).toEqual({ reason: 'home' });
	});

	it('does not take the current folder for the home folder when HOME is empty', () => {
		setHome('');

		expect(findInitFolderIssue(process.cwd())).not.toEqual({ reason: 'home' });
	});
});
