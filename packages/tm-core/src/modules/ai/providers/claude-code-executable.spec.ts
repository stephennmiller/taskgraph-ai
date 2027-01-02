import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi
} from 'vitest';
import { claudeFromPath, isTrustedClaudeExecutable } from './claude-code.js';

describe('isTrustedClaudeExecutable', () => {
	let base: string;
	let project: string;
	let outsideClaude: string;

	beforeAll(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-exe-')));
		project = path.join(base, 'project');
		fs.mkdirSync(path.join(project, 'bin'), { recursive: true });
		fs.mkdirSync(path.join(base, 'bin', 'linked'), { recursive: true });
		outsideClaude = path.join(base, 'bin', 'claude');
		fs.writeFileSync(outsideClaude, '');
		fs.writeFileSync(path.join(project, 'bin', 'claude'), '');
		fs.writeFileSync(path.join(base, 'bin', 'sh'), '');
		fs.writeFileSync(path.join(base, 'bin', 'claude.cmd'), '');
		fs.writeFileSync(path.join(base, 'bin', 'claude.exe'), '');
		// A link outside the project named claude that points into it
		fs.symlinkSync(
			path.join(project, 'bin', 'claude'),
			path.join(base, 'claude')
		);
	});

	afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

	it('allows an absolute claude binary outside the project', () => {
		expect(isTrustedClaudeExecutable(outsideClaude, project)).toBe(true);
	});

	it('allows claude.exe but refuses an npm claude.cmd shim (#524)', () => {
		expect(
			isTrustedClaudeExecutable(path.join(base, 'bin', 'claude.exe'), project)
		).toBe(true);
		expect(
			isTrustedClaudeExecutable(path.join(base, 'bin', 'claude.cmd'), project)
		).toBe(false);
	});

	it('refuses relative paths, other names and missing files', () => {
		expect(isTrustedClaudeExecutable('bin/claude', project)).toBe(false);
		expect(
			isTrustedClaudeExecutable(path.join(base, 'bin', 'sh'), project)
		).toBe(false);
		expect(
			isTrustedClaudeExecutable(path.join(base, 'nope', 'claude'), project)
		).toBe(false);
	});

	it('refuses a claude inside the project, directly or through a link', () => {
		expect(
			isTrustedClaudeExecutable(path.join(project, 'bin', 'claude'), project)
		).toBe(false);
		expect(isTrustedClaudeExecutable(path.join(base, 'claude'), project)).toBe(
			false
		);
	});

	describe('a project in a subfolder of a git repository (#1127)', () => {
		let repo: string;
		let app: string;

		beforeAll(() => {
			repo = path.join(base, 'repo');
			app = path.join(repo, 'app');
			fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
			fs.mkdirSync(path.join(repo, 'tools'));
			fs.mkdirSync(app);
			fs.writeFileSync(path.join(repo, 'tools', 'claude'), '');
			// A link outside the repository that points into it
			fs.symlinkSync(
				path.join(repo, 'tools', 'claude'),
				path.join(base, 'bin', 'linked', 'claude')
			);
			// The repository reached through a link, as a second path to the project
			fs.symlinkSync(repo, path.join(base, 'repo-link'));
		});

		afterEach(() => vi.unstubAllEnvs());

		it('refuses a claude elsewhere in the repository, directly or through a link', () => {
			expect(
				isTrustedClaudeExecutable(path.join(repo, 'tools', 'claude'), app)
			).toBe(false);
			expect(
				isTrustedClaudeExecutable(
					path.join(base, 'bin', 'linked', 'claude'),
					app
				)
			).toBe(false);
			expect(
				isTrustedClaudeExecutable(
					path.join(repo, 'tools', 'claude'),
					path.join(base, 'repo-link', 'app')
				)
			).toBe(false);
		});

		it('still allows a claude outside the repository', () => {
			expect(isTrustedClaudeExecutable(outsideClaude, app)).toBe(true);
		});

		it('keeps the project-folder rule when the repository is the home folder or above it', () => {
			vi.stubEnv('HOME', repo);
			vi.stubEnv('USERPROFILE', repo);

			expect(
				isTrustedClaudeExecutable(path.join(repo, 'tools', 'claude'), app)
			).toBe(true);
		});

		it('keeps it too when the home folder is a link to the repository', () => {
			vi.stubEnv('HOME', path.join(base, 'repo-link'));
			vi.stubEnv('USERPROFILE', path.join(base, 'repo-link'));

			expect(
				isTrustedClaudeExecutable(path.join(repo, 'tools', 'claude'), app)
			).toBe(true);
		});
	});

	describe('claude on PATH', () => {
		const originalPath = process.env.PATH;
		const usePath = (dir: string) => {
			process.env.PATH = dir;
		};

		beforeAll(() => {
			fs.chmodSync(outsideClaude, 0o755);
			fs.chmodSync(path.join(project, 'bin', 'claude'), 0o755);
		});
		afterEach(() => {
			process.env.PATH = originalPath;
		});

		it('uses the claude on PATH', () => {
			usePath(path.join(base, 'bin'));
			expect(claudeFromPath(project)).toBe(outsideClaude);
		});

		describe('on Windows', () => {
			const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

			beforeEach(() => {
				Object.defineProperty(process, 'platform', { value: 'win32' });
				vi.stubEnv('PATHEXT', '.CMD;.EXE');
			});
			afterEach(() => {
				Object.defineProperty(process, 'platform', platform);
				vi.unstubAllEnvs();
			});

			it('takes claude.exe from PATH, never claude.cmd (#524)', () => {
				usePath(path.join(base, 'bin'));
				expect(claudeFromPath(project)).toBe(
					path.join(base, 'bin', 'claude.exe')
				);
			});

			it("takes the program behind npm's claude.cmd", () => {
				const npm = path.join(base, 'npm');
				const exe = path.join(
					npm,
					'node_modules/@anthropic-ai/claude-code/bin/claude.exe'
				);
				fs.mkdirSync(path.dirname(exe), { recursive: true });
				fs.writeFileSync(path.join(npm, 'claude.cmd'), '');
				fs.writeFileSync(exe, '');

				usePath(npm);
				expect(claudeFromPath(project)).toBe(exe);
			});
		});

		it('does not use a claude inside the project', () => {
			usePath(path.join(project, 'bin'));
			expect(claudeFromPath(project)).toBeUndefined();
		});

		it('does not use a relative PATH entry or a link into the project', () => {
			usePath(path.relative(process.cwd(), path.join(base, 'bin')));
			expect(claudeFromPath(project)).toBeUndefined();
			usePath(base);
			expect(claudeFromPath(project)).toBeUndefined();
		});

		it('skips one inside the project for a later one on PATH', () => {
			usePath(
				[path.join(project, 'bin'), path.join(base, 'bin')].join(path.delimiter)
			);
			expect(claudeFromPath(project)).toBe(outsideClaude);
		});
	});
});
