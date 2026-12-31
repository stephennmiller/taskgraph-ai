/**
 * @fileoverview Which files on a container's branch keep `loop --merge` from
 * merging it, against a real git repository
 *
 * @integration
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filesToReview } from '../../../src/modules/loop/parallel/files-to-review.js';

const BRANCH = 'taskgraph/task-1';

describe('filesToReview', () => {
	let base: string;
	let root: string;
	const git = (...args: string[]) =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	const write = (name: string, text = 'x\n') => {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.rmSync(file, { force: true });
		fs.writeFileSync(file, text);
	};
	const link = (name: string, target: string) => {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.symlinkSync(target, path.join(root, name));
	};
	const commit = (message = 'work') => {
		git('add', '-A');
		git('commit', '-qm', message);
	};
	/** Commit `change` on the task's branch, then check it from main */
	const review = async (change: () => void) => {
		git('checkout', '-q', '-b', BRANCH);
		change();
		commit();
		git('checkout', '-q', 'main');
		return filesToReview(root, BRANCH);
	};

	beforeEach(() => {
		base = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), 'tm-review-'))
		);
		root = path.join(base, 'repo');
		fs.mkdirSync(root);
		vi.stubEnv('HOME', base);
		git('init', '-q', '-b', 'main');
		git('config', 'user.email', 'test@example.com');
		git('config', 'user.name', 'Test');
		git('config', 'commit.gpgsign', 'false');
		write('src/a.ts');
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		fs.rmSync(base, { recursive: true, force: true });
	});

	it('lets ordinary work through', async () => {
		write('CLAUDE.md', 'See @docs/rules.md\n');
		commit();

		expect(
			await review(() => {
				write('src/a.ts', 'y\n');
				write('README.md');
				write('docs/other.md');
			})
		).toBeUndefined();
	});

	it.each([
		'CLAUDE.md',
		'packages/web/claude.md',
		'AGENTS.md',
		'packages/web/Agents.md',
		'.claude/settings.json',
		'packages/web/.claude/skills/x/SKILL.md',
		'.mcp.json',
		'.taskgraph/config.json',
		'.taskgraph/tasks/tasks.json',
		'.gitattributes',
		'src/.gitattributes',
		'.husky/pre-commit',
		'.githooks/post-merge',
		'.lefthook/pre-commit/a.sh',
		'node_modules/.bin/tool',
		'lefthook.yml',
		'fixtures/repo/HEAD'
	])('holds a branch that adds %s', async (file) => {
		commit();

		expect(
			await review(() => {
				write(file);
				write('src/b.ts');
			})
		).toEqual([file]);
	});

	it('holds the files the approval reads by reference, there or not', async () => {
		write('CLAUDE.md', 'See @docs/rules.md and @docs/later.md\n');
		write('docs/rules.md');
		write(
			'.taskgraph/tasks/tasks.json',
			JSON.stringify({
				master: { tasks: [{ id: '1', metadata: { source: 'plan.md#a' } }] }
			})
		);
		write('plan.md', '# A\n');
		commit();

		expect(
			await review(() => {
				write('docs/rules.md', 'y\n');
				write('docs/later.md');
				write('plan.md', '# A\nmore\n');
			})
		).toEqual(['docs/later.md', 'docs/rules.md', 'plan.md']);
	});

	it('holds what an instruction file in any folder imports', async () => {
		write('packages/web/CLAUDE.md', '@AGENTS.md\n');
		write('packages/web/AGENTS.md', '@../../docs/web.md\n');
		write('docs/web.md');
		commit();

		expect(
			await review(() => {
				write('packages/web/AGENTS.md', 'y\n');
				write('docs/web.md', 'y\n');
				write('docs/other.md');
			})
		).toEqual(['docs/web.md', 'packages/web/AGENTS.md']);
	});

	it('holds a file that is here but ignored by git', async () => {
		write('.gitignore', '.env\n');
		commit();
		git('checkout', '-q', '-b', BRANCH);
		write('.env', 'theirs');
		git('add', '-f', '.env');
		git('commit', '-qm', 'work');
		git('checkout', '-q', 'main');
		write('.env', 'mine');

		expect(await filesToReview(root, BRANCH)).toEqual(['.env']);
	});

	it('holds a file changed and then put back', async () => {
		write('CLAUDE.md', 'a\n');
		commit();

		expect(
			await review(() => {
				write('CLAUDE.md', 'b\n');
				commit();
				write('CLAUDE.md', 'a\n');
				write('src/b.ts');
			})
		).toEqual(['CLAUDE.md']);
	});

	it('holds what a covered symlink leads to, and any changed symlink', async () => {
		write('AGENTS.md');
		link('CLAUDE.md', 'AGENTS.md');
		write('shared/x/SKILL.md');
		link('packages/web/.claude/skills', '../../../shared');
		commit();

		expect(
			await review(() => {
				write('AGENTS.md', 'y\n');
				write('shared/y/SKILL.md');
				link('notes', 'src');
			})
		).toEqual(['AGENTS.md', 'notes', 'shared/y/SKILL.md']);
	});

	it('holds the active hooks folder and scripts linked into it', async () => {
		write('tools/hooks/pre-commit');
		write('scripts/lint.sh');
		commit();
		git('config', 'core.hooksPath', 'tools/hooks');
		fs.mkdirSync(path.join(root, '.git/hooks'), { recursive: true });
		fs.symlinkSync(
			'../../scripts/lint.sh',
			path.join(root, '.git/hooks/pre-push')
		);

		expect(
			await review(() => {
				write('tools/hooks/post-merge');
				write('scripts/lint.sh', 'y\n');
				write('scripts/other.sh');
			})
		).toEqual(['scripts/lint.sh', 'tools/hooks/post-merge']);
	});

	it("holds files git's config includes and scripts it, Claude Code or loop runs", async () => {
		write(
			'.claude/settings.json',
			JSON.stringify({
				permissions: { allow: ['Bash(node scripts/free.js)'] },
				extraKnownMarketplaces: {
					own: { source: { source: 'directory', path: './tools/market' } }
				},
				hooks: {
					Stop: [
						{ hooks: [{ command: '"$CLAUDE_PROJECT_DIR"/scripts/stop.sh' }] },
						{
							hooks: [
								{
									command:
										'"$(git rev-parse --show-toplevel)"/scripts/top.sh; $PWD/scripts/pwd.sh'
								}
							]
						}
					]
				}
			})
		);
		write(
			'.mcp.json',
			JSON.stringify({
				mcpServers: { x: { command: 'node', args: ['./tools/mcp.js'] } }
			})
		);
		write(
			'.taskgraph/config.json',
			JSON.stringify({ loop: { smokeCommand: 'sh scripts/smoke.sh' } })
		);
		commit();
		git('config', 'include.path', '../.gitconfig');
		git('config', 'filter.x.clean', 'node scripts/clean.js %f');

		expect(
			await review(() => {
				write('.gitconfig', '');
				write('scripts/clean.js');
				write('scripts/free.js');
				write('scripts/pwd.sh');
				write('scripts/smoke.sh');
				write('scripts/stop.sh');
				write('scripts/top.sh');
				write('tools/market/p/hooks/hooks.json');
				write('tools/mcp.js');
			})
		).toEqual([
			'.gitconfig',
			'scripts/clean.js',
			'scripts/pwd.sh',
			'scripts/smoke.sh',
			'scripts/stop.sh',
			'scripts/top.sh',
			'tools/market/p/hooks/hooks.json',
			'tools/mcp.js'
		]);
	});

	it('holds a submodule, whatever git is set to ignore', async () => {
		commit();
		git('config', 'diff.ignoreSubmodules', 'all');

		expect(
			await review(() => {
				git(
					'update-index',
					'--add',
					'--cacheinfo',
					`160000,${git('rev-parse', 'HEAD')},vendor`
				);
				fs.mkdirSync(path.join(root, 'vendor'));
				write('src/b.ts');
			})
		).toEqual(['vendor']);
	});

	it('finds a file changed only in a merge commit', async () => {
		commit();
		git('config', 'log.diffMerges', 'off');

		expect(
			await review(() => {
				git('checkout', '-q', '-b', 'side');
				write('src/b.ts');
				commit();
				git('checkout', '-q', BRANCH);
				write('src/c.ts');
				commit();
				git('merge', '-q', '--no-commit', '--no-ff', 'side');
				write('CLAUDE.md');
			})
		).toEqual(['CLAUDE.md']);
	});

	it('rejects when the branch is missing', async () => {
		commit();

		await expect(filesToReview(root, BRANCH)).rejects.toThrow();
	});
});
