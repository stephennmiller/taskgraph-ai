/**
 * @fileoverview `init --file-size-hook`: the .githooks/ files, package.json's
 * prepare script and core.hooksPath, in real temp repositories
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializeProject } from './init.service.js';

const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

describe('initializeProject with fileSizeHook', () => {
	let projectDir: string;
	let homeDir: string;
	const savedHome = process.env.HOME;
	const file = (name: string) => path.join(projectDir, name);
	const read = (name: string) => fs.readFileSync(file(name), 'utf8');
	const init = (initGit = true) =>
		initializeProject({
			projectRoot: projectDir,
			claudeCode: false,
			initGit,
			fileSizeHook: true
		});
	const hooksPath = () => {
		try {
			return git(projectDir, 'config', '--get', 'core.hooksPath');
		} catch {
			return '';
		}
	};

	beforeEach(() => {
		homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-home-'));
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-hook-'));
		process.env.HOME = homeDir;
	});

	afterEach(() => {
		process.env.HOME = savedHome;
		fs.rmSync(projectDir, { recursive: true, force: true });
		fs.rmSync(homeDir, { recursive: true, force: true });
	});

	it('writes the generic hook and adds the prepare script', () => {
		fs.writeFileSync(
			file('package.json'),
			'{\n  "name": "app",\n  "scripts": { "test": "vitest" }\n}\n'
		);

		const result = init();

		const checker = read('.githooks/check-file-size.mjs');
		expect(checker).toContain('LEGACY_OVERSIZED = new Set([])');
		expect(checker).toContain('.taskgraph\\/tasks');
		expect(checker).not.toContain('evals');
		expect(read('.githooks/install.mjs')).not.toContain('pre-push');
		expect(fs.statSync(file('.githooks/pre-commit')).mode & 0o111).not.toBe(0);
		const pkg = JSON.parse(read('package.json'));
		expect(pkg.scripts).toEqual({
			test: 'vitest',
			prepare: 'node .githooks/install.mjs'
		});
		// Keeps the file's two-space indent
		expect(read('package.json')).toContain('\n  "name"');
		expect(hooksPath()).toBe('.githooks');
		expect(result.changes.map((change) => change.path)).toEqual(
			expect.arrayContaining(['.githooks/', 'package.json'])
		);
		expect(result.hints).toEqual([]);
		expect(result.failed).toBe(false);
	});

	it('sets core.hooksPath and says how other clones turn it on without a package.json', () => {
		const result = init();

		expect(hooksPath()).toBe('.githooks');
		expect(fs.existsSync(file('package.json'))).toBe(false);
		expect(result.hints).toEqual([
			{
				path: '.githooks/',
				note: 'on here; other clones run `git config core.hooksPath .githooks`'
			}
		]);
	});

	it('keeps existing hook files, a prepare script and another hooks path', () => {
		fs.mkdirSync(file('.githooks'));
		fs.writeFileSync(file('.githooks/pre-commit'), 'mine\n');
		const pkgText = '{"scripts":{"prepare":"husky"}}\n';
		fs.writeFileSync(file('package.json'), pkgText);
		git(projectDir, 'init', '-q');
		git(projectDir, 'config', 'core.hooksPath', '.husky');

		const result = init();

		expect(read('.githooks/pre-commit')).toBe('mine\n');
		expect(fs.existsSync(file('.githooks/check-file-size.mjs'))).toBe(true);
		expect(read('package.json')).toBe(pkgText);
		expect(hooksPath()).toBe('.husky');
		expect(result.hints.map((hint) => hint.path)).toEqual([
			'.githooks/pre-commit',
			'package.json',
			'.githooks/'
		]);
	});

	it('reports nothing new on a second run', () => {
		init();
		const result = init();

		expect(result.changes).toEqual([]);
	});

	it('leaves core.hooksPath unset when .git/hooks has hooks of its own', () => {
		git(projectDir, 'init', '-q');
		fs.writeFileSync(file('.git/hooks/pre-commit'), '#!/bin/sh\n');

		const result = init();

		expect(hooksPath()).toBe('');
		expect(result.hints).toEqual([
			expect.objectContaining({
				path: '.githooks/',
				note: expect.stringContaining('(pre-commit)')
			})
		]);

		// install.mjs, which prepare runs in each clone, leaves it too
		execFileSync('node', ['.githooks/install.mjs'], { cwd: projectDir });
		expect(hooksPath()).toBe('');
		fs.rmSync(file('.git/hooks/pre-commit'));
		execFileSync('node', ['.githooks/install.mjs'], { cwd: projectDir });
		expect(hooksPath()).toBe('.githooks');
	});

	it('adds nothing in a folder below the top of the repository', () => {
		git(projectDir, 'init', '-q');
		const outer = projectDir;
		projectDir = path.join(outer, 'pkg');
		fs.mkdirSync(projectDir);

		const result = init(false);
		projectDir = outer;

		expect(fs.existsSync(file('pkg/.githooks'))).toBe(false);
		expect(hooksPath()).toBe('');
		expect(result.hints).toEqual([
			expect.objectContaining({
				path: '.githooks/',
				note: expect.stringContaining('not added')
			})
		]);
	});

	it('says the hook is off outside a Git repository', () => {
		const result = init(false);

		expect(fs.existsSync(file('.githooks/pre-commit'))).toBe(true);
		expect(result.hints).toEqual([
			{
				path: '.githooks/',
				note: 'off: not a Git repository; run `git config core.hooksPath .githooks` in one'
			}
		]);
	});
});
