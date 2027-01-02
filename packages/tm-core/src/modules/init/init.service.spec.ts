import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UPSTREAM_DIR } from '../migration/upstream-import.js';
import { CURRENT_SCHEMA_VERSION } from '../storage/adapters/file-storage/schema-version.js';
import {
	initializeProject,
	planInit,
	setUpMergeDriver
} from './init.service.js';
import { ALIAS_LINE } from './shell-aliases.js';

const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

describe('initializeProject', () => {
	let projectDir: string;
	let homeDir: string;
	const saved = { HOME: process.env.HOME, SHELL: process.env.SHELL };
	const read = (file: string) =>
		fs.readFileSync(path.join(projectDir, file), 'utf8');
	const exists = (file: string) => fs.existsSync(path.join(projectDir, file));
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(projectDir, file)), {
			recursive: true
		});
		fs.writeFileSync(path.join(projectDir, file), text);
	};

	beforeEach(() => {
		homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-home-'));
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-init-'));
		process.env.HOME = homeDir;
		process.env.SHELL = '/bin/zsh';
	});

	afterEach(() => {
		process.env.HOME = saved.HOME;
		process.env.SHELL = saved.SHELL;
		fs.rmSync(projectDir, { recursive: true, force: true });
		fs.rmSync(homeDir, { recursive: true, force: true });
	});

	it('sets up a new project', () => {
		const result = initializeProject({
			projectRoot: projectDir,
			claudeCode: true,
			responseLanguage: 'English'
		});

		for (const dir of ['tasks', 'docs', 'reports', 'templates']) {
			expect(exists(`.taskgraph/${dir}`)).toBe(true);
		}
		const state = JSON.parse(read('.taskgraph/state.json'));
		expect(state).toMatchObject({
			currentTag: 'master',
			branchTagMapping: {},
			migrationNoticeShown: true
		});
		const tasks = JSON.parse(read('.taskgraph/tasks/tasks.json'));
		expect(tasks.master.tasks).toEqual([]);
		expect(tasks.master.metadata.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
		// As a save leaves it, so `format --check` passes on a new project
		expect(read('.taskgraph/tasks/tasks.json')).toBe(
			JSON.stringify(tasks, null, 2)
		);
		expect(tasks.master.metadata).toMatchObject({
			version: '1.0.0',
			tags: ['master'],
			highestId: 0
		});
		const config = JSON.parse(read('.taskgraph/config.json'));
		expect(config.storage).toEqual({ type: 'file', operatingMode: 'solo' });
		expect(config.global.responseLanguage).toBe('English');
		expect(exists('.taskgraph/templates/example_prd.txt')).toBe(true);
		expect(exists('.taskgraph/templates/example_prd_rpg.txt')).toBe(true);
		expect(exists('.env.example')).toBe(false);
		// A .gitignore init creates keeps its starter list, so an
		// agent's `git add -A` doesn't commit node_modules/
		const ignored = read('.gitignore').split('\n');
		expect(ignored).toEqual(
			expect.arrayContaining([
				'node_modules/',
				'.env',
				'*.log',
				'.vscode',
				'.DS_Store',
				'.taskgraph/state.json',
				'.taskgraph/config.local.json'
			])
		);
		expect(ignored.slice(-3)).toEqual([
			'# Task files',
			'# .taskgraph/tasks/',
			''
		]);
		expect(read('CLAUDE.md')).toContain('@./.taskgraph/CLAUDE.md');
		expect(exists('.mcp.json')).toBe(false);
		// A new repository with the tasks.json merge driver
		expect(git(projectDir, 'rev-parse', '--is-inside-work-tree')).toBe('true');
		expect(read('.gitattributes')).toContain('merge=taskgraph');

		expect(result.alreadySetUp).toBe(false);
		expect(result.failed).toBe(false);
		expect(result.changes.map((change) => change.path)).toEqual([
			'.taskgraph/',
			'.git/',
			'.gitignore',
			'.gitattributes',
			'CLAUDE.md'
		]);
		expect(result.problems).toEqual([]);
		expect(result.imported).toBeUndefined();
	});

	it.each([
		[true, '# .taskgraph/tasks/'],
		[false, '.taskgraph/tasks/']
	])(
		"adds only TaskGraph's lines to a .gitignore the project has (#1147)",
		(storeTasksInGit, taskLine) => {
			write('.gitignore', 'dist/\n');

			const result = initializeProject({
				projectRoot: projectDir,
				claudeCode: false,
				storeTasksInGit
			});

			expect(read('.gitignore')).toBe(
				[
					'dist/',
					'',
					'# TaskGraph per-machine files',
					'.taskgraph/state.json',
					'.taskgraph/config.local.json',
					'',
					'# Task files',
					taskLine,
					''
				].join('\n')
			);
			expect(result.changes).toContainEqual({
				path: '.gitignore',
				note: 'added TaskGraph entries'
			});
		}
	);

	it('keeps the lines an earlier release added to .gitignore', () => {
		const earlier =
			'dist/\n\n# Logs\nlogs\n*.log\nnode_modules/\n.env\n.vscode\n# TaskGraph per-machine files\n.taskgraph/state.json\n.taskgraph/config.local.json\n\n# Task files\n# .taskgraph/tasks/\n';
		write('.gitignore', earlier);

		initializeProject({ projectRoot: projectDir, claudeCode: false });

		expect(read('.gitignore')).toBe(earlier);
	});

	it('keeps what the user has on a second run and reports no changes', () => {
		initializeProject({ projectRoot: projectDir, claudeCode: true });
		write('.env.example', 'MINE=1\n');
		write('.taskgraph/templates/example_prd.txt', 'my template');
		write('.taskgraph/tasks/tasks.json', '{"master":{"tasks":[{"id":"1"}]}}');
		const before = {
			gitignore: read('.gitignore'),
			claude: read('CLAUDE.md'),
			state: read('.taskgraph/state.json')
		};

		const result = initializeProject({
			projectRoot: projectDir,
			claudeCode: true
		});

		expect(read('.env.example')).toBe('MINE=1\n');
		expect(read('.taskgraph/templates/example_prd.txt')).toBe('my template');
		expect(read('.taskgraph/tasks/tasks.json')).toBe(
			'{"master":{"tasks":[{"id":"1"}]}}'
		);
		expect(read('.gitignore')).toBe(before.gitignore);
		expect(read('CLAUDE.md')).toBe(before.claude);
		expect(read('.taskgraph/state.json')).toBe(before.state);
		expect(result.alreadySetUp).toBe(true);
		expect(result.changes).toEqual([]);
	});

	it('keeps the task storage choice an earlier init wrote', () => {
		initializeProject({
			projectRoot: projectDir,
			claudeCode: false,
			storeTasksInGit: false
		});
		initializeProject({ projectRoot: projectDir, claudeCode: false });

		expect(read('.gitignore')).toContain('# Task files\n.taskgraph/tasks/\n');
		expect(exists('.gitattributes')).toBe(false);
	});

	it('saves the project name to config.json (#1183)', () => {
		initializeProject({
			projectRoot: projectDir,
			claudeCode: false,
			projectName: ' tidemark '
		});

		const config = JSON.parse(read('.taskgraph/config.json'));
		expect(config.global.projectName).toBe('tidemark');
	});

	it('keeps the --name over the imported project name', () => {
		write(
			`${UPSTREAM_DIR}/config.json`,
			JSON.stringify({ global: { projectName: 'Upstream' } })
		);
		write(
			`${UPSTREAM_DIR}/tasks/tasks.json`,
			JSON.stringify({ master: { tasks: [] } })
		);

		initializeProject({
			projectRoot: projectDir,
			claudeCode: false,
			initGit: false,
			projectName: 'tidemark',
			importUpstream: true
		});

		const config = JSON.parse(read('.taskgraph/config.json'));
		expect(config.global.projectName).toBe('tidemark');
	});

	it('keeps the default name and warns on a name with a line break', () => {
		const result = initializeProject({
			projectRoot: projectDir,
			claudeCode: false,
			projectName: 'tide\nmark'
		});

		const config = JSON.parse(read('.taskgraph/config.json'));
		expect(config.global.projectName).toBe('TaskGraph');
		expect(result.problems).toEqual([
			expect.objectContaining({
				level: 'warn',
				message: expect.stringContaining('Failed to set project name')
			})
		]);
	});

	it('skips git init with initGit: false and Claude Code with claudeCode: false', () => {
		const result = initializeProject({
			projectRoot: projectDir,
			initGit: false,
			claudeCode: false
		});

		expect(exists('.git')).toBe(false);
		expect(exists('.gitattributes')).toBe(false);
		expect(exists('CLAUDE.md')).toBe(false);
		expect(result.problems).toEqual([]);
	});

	it('uses the repository the folder is already in', () => {
		git(projectDir, 'init', '-q');
		const sub = path.join(projectDir, 'app');
		fs.mkdirSync(sub);

		initializeProject({ projectRoot: sub, claudeCode: false });

		expect(fs.existsSync(path.join(sub, '.git'))).toBe(false);
		expect(fs.existsSync(path.join(sub, '.gitattributes'))).toBe(true);
	});

	it('adds the tm alias only when asked, once', () => {
		fs.writeFileSync(path.join(homeDir, '.zshrc'), '# mine\n');

		initializeProject({ projectRoot: projectDir, claudeCode: false });
		expect(fs.readFileSync(path.join(homeDir, '.zshrc'), 'utf8')).toBe(
			'# mine\n'
		);

		const result = initializeProject({
			projectRoot: projectDir,
			claudeCode: false,
			aliases: true
		});
		initializeProject({
			projectRoot: projectDir,
			claudeCode: false,
			aliases: true
		});

		const rc = fs.readFileSync(path.join(homeDir, '.zshrc'), 'utf8');
		expect(rc.split(ALIAS_LINE)).toHaveLength(2);
		expect(result.changes).toEqual([
			{ path: '~/.zshrc', note: 'added the `tm` alias; open a new terminal' }
		]);
	});

	it('warns and writes nothing for aliases when the shell or its file is unknown', () => {
		process.env.SHELL = '/bin/fish';
		const fish = initializeProject({
			projectRoot: projectDir,
			claudeCode: false,
			aliases: true
		});
		process.env.SHELL = '/bin/zsh';
		const zsh = initializeProject({
			projectRoot: projectDir,
			claudeCode: false,
			aliases: true
		});

		expect(fs.readdirSync(homeDir)).toEqual([]);
		expect(fish.problems).toEqual([
			{
				level: 'warn',
				message: "Couldn't add the tm alias: the shell is not zsh or bash"
			}
		]);
		expect(zsh.problems).toEqual([
			{
				level: 'warn',
				message: `Couldn't add the tm alias: ${path.join(homeDir, '.zshrc')} not found`
			}
		]);
	});

	it('moves per-machine settings from config.json to config.local.json', () => {
		initializeProject({ projectRoot: projectDir, claudeCode: false });
		const config = JSON.parse(read('.taskgraph/config.json'));
		config.claudeCode = { pathToClaudeCodeExecutable: '/opt/claude' };
		write('.taskgraph/config.json', JSON.stringify(config));

		const result = initializeProject({
			projectRoot: projectDir,
			claudeCode: false
		});

		expect(JSON.parse(read('.taskgraph/config.local.json'))).toMatchObject({
			claudeCode: { pathToClaudeCodeExecutable: '/opt/claude' }
		});
		expect(result.changes[0]).toEqual({
			path: '.taskgraph/config.local.json',
			note: "this machine's settings, moved from config.json"
		});
	});

	it('hints at a state.json Git still tracks', () => {
		initializeProject({ projectRoot: projectDir, claudeCode: false });
		git(projectDir, 'add', '-f', '.taskgraph/state.json');

		const result = initializeProject({
			projectRoot: projectDir,
			claudeCode: false
		});

		expect(result.hints).toEqual([
			{
				path: '.taskgraph/state.json',
				note: 'ignored but still tracked; `git rm --cached` it'
			}
		]);
	});

	it('says once that the old unanchored ignore lines stopped hiding other tasks folders', () => {
		write('.gitignore', '# Task files\ntasks.json\ntasks/\n');
		write('tasks/notes.txt', 'private');

		const first = initializeProject({
			projectRoot: projectDir,
			claudeCode: false
		});
		const second = initializeProject({
			projectRoot: projectDir,
			claudeCode: false
		});

		expect(first.hints).toEqual([
			{
				path: '.gitignore',
				note: 'now ignores only `.taskgraph/tasks/`; a `tasks/` folder or `tasks.json` elsewhere is no longer ignored'
			}
		]);
		expect(second.hints).toEqual([]);
	});

	it("gives no hint when the old lines were commented out or are the user's own", () => {
		write('.gitignore', 'tasks/\n\n# Task files\n# tasks.json\n# tasks/\n');

		const result = initializeProject({
			projectRoot: projectDir,
			claudeCode: false
		});

		expect(result.hints).toEqual([]);
	});

	it('reports a step that failed and carries on', () => {
		write('.taskgraph/config.json', '{ not json');

		const result = initializeProject({
			projectRoot: projectDir,
			claudeCode: false,
			responseLanguage: 'English'
		});

		expect(read('.taskgraph/config.json')).toBe('{ not json');
		expect(result.problems.map((problem) => problem.level)).toContain('error');
		expect(result.failed).toBe(true);
		expect(
			result.problems.some((problem) =>
				problem.message.startsWith('Failed to set response language')
			)
		).toBe(true);
		expect(exists('.gitignore')).toBe(true);
	});

	it('reports a .gitignore it could not write once', () => {
		fs.mkdirSync(path.join(projectDir, '.gitignore'));

		const result = initializeProject({
			projectRoot: projectDir,
			initGit: false,
			claudeCode: false
		});

		expect(
			result.problems.filter((problem) => problem.message.includes('gitignore'))
		).toEqual([
			{
				level: 'error',
				message: expect.stringMatching(/^Failed to create \.gitignore: EISDIR/)
			}
		]);
		expect(result.failed).toBe(true);
	});

	it('says why git init failed instead of "Git not available"', () => {
		write('.git', 'not a gitdir line');

		const result = initializeProject({
			projectRoot: projectDir,
			claudeCode: false
		});

		expect(result.problems).toEqual([
			{
				level: 'warn',
				message: expect.stringMatching(
					/^Couldn't start a Git repository: fatal: .*gitfile/
				)
			}
		]);
		expect(result.failed).toBe(false);
	});

	it('hands each problem to onProblem before a later step throws', () => {
		write('.taskgraph/config.json', '{ not json');
		const seen: string[] = [];

		// No upstream folder: the import throws after the config steps failed
		expect(() =>
			initializeProject({
				projectRoot: projectDir,
				claudeCode: false,
				importUpstream: true,
				onProblem: (problem) => seen.push(problem.message)
			})
		).toThrow();

		expect(
			seen.some((message) => message.startsWith('Error updating config'))
		).toBe(true);
	});
});

describe('planInit', () => {
	let projectDir: string;

	beforeEach(() => {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-plan-'));
	});

	afterEach(() => {
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('starts Git and the merge driver outside a repository', () => {
		expect(
			planInit(projectDir, {
				initGit: true,
				storeTasksInGit: true,
				aliases: false
			})
		).toEqual({ startGit: true, mergeDriver: true, aliasFile: null });
		expect(
			planInit(projectDir, {
				initGit: false,
				storeTasksInGit: true,
				aliases: false
			})
		).toEqual({ startGit: false, mergeDriver: false, aliasFile: null });
		expect(fs.readdirSync(projectDir)).toEqual([]);
	});

	it('uses an existing repository even with initGit: false', () => {
		git(projectDir, 'init', '-q');

		expect(
			planInit(projectDir, {
				initGit: false,
				storeTasksInGit: true,
				aliases: false
			})
		).toEqual({ startGit: false, mergeDriver: true, aliasFile: null });
	});
});

describe.skipIf(process.platform === 'win32')('links in the project', () => {
	let projectDir: string;
	let outside: string;
	const link = (file: string, target: string) => {
		const full = path.join(projectDir, file);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.symlinkSync(target, full);
	};
	const init = () =>
		initializeProject({
			projectRoot: projectDir,
			initGit: false,
			claudeCode: true,
			responseLanguage: 'English'
		});

	beforeEach(() => {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-init-'));
		outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-outside-'));
	});

	afterEach(() => {
		fs.rmSync(projectDir, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	});

	const files = [
		'.taskgraph/config.json',
		'.taskgraph/config.local.json',
		'.taskgraph/state.json',
		'.taskgraph/CLAUDE.md',
		'.taskgraph/tasks/tasks.json',
		'.taskgraph/templates/example_prd.txt',
		'.taskgraph/templates/example_prd_rpg.txt',
		'.gitignore',
		'CLAUDE.md'
	];

	it.each(files)('leaves the target of a link at %s alone', (file) => {
		const target = path.join(outside, 'victim');
		fs.writeFileSync(target, '{"keep":"me"}');
		link(file, target);

		const result = init();

		expect(result.failed).toBe(true);
		expect(fs.readFileSync(target, 'utf8')).toBe('{"keep":"me"}');
	});

	it.each(files)('writes nothing through a dangling link at %s', (file) => {
		link(file, path.join(outside, 'victim'));

		expect(init().failed).toBe(true);
		expect(fs.readdirSync(outside)).toEqual([]);
	});

	it.each([
		'.taskgraph',
		'.taskgraph/tasks',
		'.taskgraph/docs',
		'.taskgraph/reports',
		'.taskgraph/templates'
	])('writes nothing into a folder link at %s', (dir) => {
		link(dir, outside);

		expect(init().failed).toBe(true);
		expect(fs.readdirSync(outside)).toEqual([]);
	});

	it('stops before writing anything', () => {
		link('.gitignore', path.join(outside, 'victim'));

		init();

		expect(fs.readdirSync(projectDir)).toEqual(['.gitignore']);
	});

	it('still follows a link to another file in the project', () => {
		fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), '# Mine\n');
		link('CLAUDE.md', 'AGENTS.md');

		expect(init().failed).toBe(false);
		expect(
			fs.lstatSync(path.join(projectDir, 'CLAUDE.md')).isSymbolicLink()
		).toBe(true);
		expect(
			fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8')
		).toContain('@./.taskgraph/CLAUDE.md');
	});

	it('works in a project reached through a link', () => {
		const viaLink = path.join(outside, 'project');
		fs.symlinkSync(projectDir, viaLink);

		const result = initializeProject({
			projectRoot: viaLink,
			initGit: false,
			claudeCode: true
		});

		expect(result.failed).toBe(false);
		expect(fs.existsSync(path.join(projectDir, 'CLAUDE.md'))).toBe(true);
	});

	describe('.gitattributes', () => {
		const target = () => path.join(outside, 'victim');

		beforeEach(() => {
			git(projectDir, 'init', '-q');
			fs.writeFileSync(target(), 'keep\n');
			link('.gitattributes', target());
		});

		it('init --merge-driver leaves the target of a link alone', () => {
			expect(() => setUpMergeDriver(projectDir, '/cli.js')).toThrow(/symlink/);
			expect(fs.readFileSync(target(), 'utf8')).toBe('keep\n');
		});

		it('init warns and leaves the target of a link alone', () => {
			const result = initializeProject({
				projectRoot: projectDir,
				claudeCode: false
			});

			expect(result.problems.map((p) => p.message).join()).toMatch(/symlink/);
			expect(fs.readFileSync(target(), 'utf8')).toBe('keep\n');
		});
	});
});
