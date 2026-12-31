import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isLoopTrusted, trustLoop } from './loop-trust.js';

describe('instruction files below the project folder', () => {
	let base: string;
	let home: string;
	let repo: string;
	let project: string;
	const write = (file: string, text: string, from = project) => {
		const full = path.join(from, file);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, text);
	};
	const git = (...args: string[]) =>
		execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
	const trusted = () => isLoopTrusted(project, home);

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-nest-')));
		home = path.join(base, 'home');
		repo = path.join(base, 'repo');
		project = repo;
		fs.mkdirSync(home);
		fs.mkdirSync(repo);
		git('init', '-q');
		write('.taskgraph/tasks/tasks.json', '{"master":{"tasks":[]}}');
	});

	afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

	const FILES = [
		'packages/api/CLAUDE.md',
		'packages/api/AGENTS.md',
		'packages/api/.claude/CLAUDE.md',
		'packages/api/.claude/AGENTS.md',
		'packages/api/.claude/rules/deep/style.md',
		'packages/api/.claude/skills/deploy/run.sh',
		'AGENTS.md'
	];

	it.each(FILES)('asks again when %s appears, changes or goes', (file) => {
		trustLoop(project, home);
		write(file, 'Old');
		expect(trusted()).toBe(false);

		git('add', '-A');
		trustLoop(project, home);
		expect(trusted()).toBe(true);
		write(file, 'New');
		expect(trusted()).toBe(false);

		trustLoop(project, home);
		fs.rmSync(path.join(project, file));
		expect(trusted()).toBe(false);
	});

	it.each(FILES)('asks again when %s changes outside a repository', (file) => {
		fs.rmSync(path.join(repo, '.git'), { recursive: true });
		write(file, 'Old');
		trustLoop(project, home);
		expect(trusted()).toBe(true);

		write(file, 'New');

		expect(trusted()).toBe(false);
	});

	it('asks again when a file a nested CLAUDE.md imports changes', () => {
		write('packages/api/CLAUDE.md', '@guide.md');
		write('packages/api/guide.md', 'Old');
		trustLoop(project, home);

		write('packages/api/guide.md', 'New');

		expect(trusted()).toBe(false);
	});

	it('counts a tracked file that git ignores, but not an untracked one', () => {
		write('.gitignore', 'vendor\n');
		write('vendor/a/CLAUDE.md', 'Old');
		trustLoop(project, home);
		write('vendor/a/CLAUDE.md', 'New');
		expect(trusted()).toBe(true);

		git('add', '-f', 'vendor/a/CLAUDE.md');
		trustLoop(project, home);
		write('vendor/a/CLAUDE.md', 'Newer');
		expect(trusted()).toBe(false);
	});

	it('counts a nested CLAUDE.local.md only once git tracks it', () => {
		write('api/CLAUDE.local.md', 'Old');
		trustLoop(project, home);
		write('api/CLAUDE.local.md', 'New');
		expect(trusted()).toBe(true);

		git('add', '-A');
		expect(trusted()).toBe(false);
	});

	it('counts files in a submodule and behind a link out of the project', () => {
		project = path.join(repo, 'app');
		write('.taskgraph/tasks/tasks.json', '{"master":{"tasks":[]}}');
		write('shared/CLAUDE.md', 'Old', repo);
		fs.symlinkSync('../shared', path.join(project, 'shared'));
		git('add', '-A');
		git(
			'update-index',
			'--add',
			'--cacheinfo',
			`160000,${'1'.repeat(40)},app/lib`
		);
		execFileSync('git', ['init', '-q', path.join(project, 'lib')]);
		write('lib/CLAUDE.md', 'Old');
		write('lib/.gitignore', 'build\n');
		trustLoop(project, home);
		expect(trusted()).toBe(true);

		write('lib/build/CLAUDE.md', 'Built');
		expect(trusted()).toBe(true);

		write('shared/CLAUDE.md', 'New', repo);
		expect(trusted()).toBe(false);

		trustLoop(project, home);
		write('lib/CLAUDE.md', 'New');
		expect(trusted()).toBe(false);
	});

	/** Moves the project into `app`, so that `repo` is the folder above it */
	const useSubfolder = () => {
		project = path.join(repo, 'app');
		write('.taskgraph/tasks/tasks.json', '{"master":{"tasks":[]}}');
	};

	it('follows links to folders that hold links, and ones that lead back', () => {
		useSubfolder();
		write('other/CLAUDE.md', 'Old', repo);
		write('shared/README.md', 'Shared', repo);
		fs.symlinkSync('../other', path.join(repo, 'shared/deep'));
		fs.symlinkSync('../shared', path.join(repo, 'other/back'));
		fs.symlinkSync('../shared', path.join(project, 'shared'));
		git('add', '-A');
		trustLoop(project, home);
		expect(trusted()).toBe(true);

		write('other/CLAUDE.md', 'New', repo);

		expect(trusted()).toBe(false);
	});

	it.each(['a/.claude/x', '.claude/worktrees'])(
		'covers a linked folder that %s leads to as well',
		(link) => {
			useSubfolder();
			write('shared/CLAUDE.md', 'Old', repo);
			const other = path.join(project, link);
			fs.mkdirSync(path.dirname(other), { recursive: true });
			fs.symlinkSync(path.join(repo, 'shared'), other);
			fs.symlinkSync('../shared', path.join(project, 's'));
			git('add', '-A');
			trustLoop(project, home);
			expect(trusted()).toBe(true);

			write('shared/CLAUDE.md', 'New', repo);

			expect(trusted()).toBe(false);
		}
	);

	it('covers the whole repository when a link leads to its top', () => {
		useSubfolder();
		fs.symlinkSync('..', path.join(project, 'up'));
		write('lib/node_modules/x/CLAUDE.md', 'Old', repo);
		git('add', '-A');
		trustLoop(project, home);
		expect(trusted()).toBe(true);

		write('lib/node_modules/x/CLAUDE.md', 'New', repo);

		expect(trusted()).toBe(false);
	});

	it.each([
		'AGENTS.md',
		'.mcp.json',
		'.claude/AGENTS.md',
		'.claude/agents/review.md',
		'.claude/commands/fix.md',
		'.claude/output-styles/short.md',
		'.claude/workflows/ship.js'
	])('asks again when %s in a folder above appears or changes', (file) => {
		useSubfolder();
		trustLoop(project, home);
		write(file, 'Old', repo);
		expect(trusted()).toBe(false);

		trustLoop(project, home);
		write(file, 'New', repo);
		expect(trusted()).toBe(false);
	});

	it('counts the local settings at the top of the repository once git tracks them', () => {
		useSubfolder();
		trustLoop(project, home);
		write('.claude/settings.local.json', '{}', repo);
		expect(trusted()).toBe(true);

		git('add', '-f', '.claude/settings.local.json');
		expect(trusted()).toBe(false);
	});

	it.each(['file', 'link to itself'])(
		'takes a .claude above that is a %s',
		(kind) => {
			useSubfolder();
			const claude = path.join(repo, '.claude');
			if (kind === 'file') fs.writeFileSync(claude, '');
			else fs.symlinkSync('.claude', claude);

			trustLoop(project, home);

			expect(trusted()).toBe(true);
		}
	);

	it('keeps the approval when other files or a checkout below change', () => {
		trustLoop(project, home);

		write('packages/api/README.md', 'New');
		write('packages/api/.claude/settings.json', '{}');
		write('.taskgraph/CLAUDE.local.md', 'New');
		// A linked worktree, which git lists as one entry
		write('.worktrees/x/CLAUDE.md', 'New');
		execFileSync('git', ['init', '-q', path.join(project, '.worktrees/x')]);

		expect(trusted()).toBe(true);
	});
});
