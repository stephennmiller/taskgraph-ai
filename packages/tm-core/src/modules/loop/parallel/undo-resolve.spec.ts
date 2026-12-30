/**
 * @fileoverview undoResolve against a real git repository (#1280)
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { undoResolve } from './undo-resolve.js';

describe('undoResolve', () => {
	const branch = 'taskgraph/task-1';
	let root: string;
	let worktree: string;
	let tip: string;
	const git = (cwd: string, ...args: string[]) =>
		execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
	const edit = (dir: string) =>
		fs.writeFileSync(path.join(dir, 'a.txt'), 'edited\n');
	const read = (dir: string) =>
		fs.readFileSync(path.join(dir, 'a.txt'), 'utf8').trim();

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-undo-'));
		worktree = path.join(root, 'wt');
		git(root, 'init', '-q', '-b', 'main');
		git(root, 'config', 'user.email', 't@example.com');
		git(root, 'config', 'user.name', 'T');
		fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
		git(root, 'add', 'a.txt');
		git(root, 'commit', '-qm', 'one');
		git(root, 'worktree', 'add', '-q', '-b', branch, worktree);
		tip = git(worktree, 'rev-parse', 'HEAD');
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it('puts the branch and its files back, also after a commit', async () => {
		edit(worktree);
		git(worktree, 'commit', '-qam', 'half a merge');

		await undoResolve(worktree, branch, tip);

		expect(git(root, 'rev-parse', branch)).toBe(tip);
		expect(read(worktree)).toBe('one');
	});

	it("never resets the project's own checkout, when the worktree lost its .git", async () => {
		// On the task's branch, so only the folder check stops it
		fs.rmSync(path.join(worktree, '.git'));
		git(root, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`);
		edit(root);

		await undoResolve(worktree, branch, tip);

		expect(read(root)).toBe('edited');
	});
});
