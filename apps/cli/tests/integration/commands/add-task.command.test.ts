/**
 * @fileoverview What `taskgraph add-task` prints, run through the built CLI.
 * The AI path uses the fake `claude` program, so no real model is called.
 *
 * @integration
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTask, createTasksFile } from '@tm/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installFakeClaude } from '../../fakes/install-fake-claude.mjs';
import { getCliBinPath } from '../../helpers/test-utils.js';

const binPath = getCliBinPath();
const built = fs.existsSync(binPath);
if (!built && process.env.CI) {
	throw new Error(
		`${binPath} is missing; run npm run build before these tests in CI`
	);
}

const BOXES = /[╭╮╰╯│┌┐└┘├┤]/;

describe.skipIf(!built)('add-task command output', () => {
	let project: string;
	let work: string;
	let env: NodeJS.ProcessEnv;

	const tasksFile = () =>
		path.join(project, '.taskgraph', 'tasks', 'tasks.json');
	const addTask = (...args: string[]) =>
		spawnSync(process.execPath, [binPath, 'add-task', ...args], {
			cwd: project,
			encoding: 'utf8',
			timeout: 25000,
			env
		});

	beforeEach(() => {
		project = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-add-task-'));
		work = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-add-task-work-'));
		env = { ...process.env, TASKGRAPH_SKIP_AUTO_UPDATE: '1' };
		spawnSync('git', ['init', '-q'], { cwd: project });
		const init = spawnSync(process.execPath, [binPath, 'init', '--yes'], {
			cwd: project,
			encoding: 'utf8',
			env
		});
		expect(init.status).toBe(0);
		fs.writeFileSync(
			path.join(project, '.taskgraph', 'tasks', 'tasks.json'),
			JSON.stringify(
				createTasksFile({
					tasks: [
						createTask({ id: 1, title: 'Set up the database schema' }),
						createTask({ id: 2, title: 'Email and password sign-in' })
					]
				}),
				null,
				2
			)
		);
	});

	afterEach(() => {
		fs.rmSync(project, { recursive: true, force: true });
		fs.rmSync(work, { recursive: true, force: true });
	});

	it('adds every task in a --batch file and lists what each waits on', () => {
		const list = path.join(work, 'plan.json');
		fs.writeFileSync(
			list,
			JSON.stringify({
				tasks: [
					{ id: 'api', title: 'Add the login endpoint' },
					{ title: 'Build the login page', dependencies: ['api', 1] }
				]
			})
		);

		const res = addTask('--batch', list);

		expect(res.status).toBe(0);
		expect(res.stdout).toContain(
			[
				'✓ Added 2 tasks',
				'  3  Add the login endpoint',
				'  4  Build the login page    waits on 3, 1',
				'Next: taskgraph next to start one'
			].join('\n')
		);
	});

	it('refuses --batch with a title, and a --batch file it cannot read', () => {
		const before = fs.readFileSync(tasksFile(), 'utf8');

		const both = addTask('Fix it', '--batch', 'plan.json');
		const missing = addTask('--batch', 'plan.json');

		expect(both.status).toBe(1);
		expect(both.stderr).toContain('--batch takes the tasks from its file');
		expect(missing.status).toBe(1);
		expect(missing.stderr).toContain("Couldn't read plan.json: ENOENT");
		expect(fs.readFileSync(tasksFile(), 'utf8')).toBe(before);
	});

	it('confirms a manual task in one ✓ line, its dependency and one next step', () => {
		const res = addTask(
			'--title=Write the README',
			'--description=Setup, scripts and env vars',
			'--dependencies=1'
		);

		expect(res.status).toBe(0);
		expect(res.stdout).toContain(
			[
				'✓ Added task 3  Write the README · medium priority',
				'  Depends on  1  Set up the database schema',
				'Next: taskgraph show 3 to read it, or taskgraph expand 3 to break it down'
			].join('\n')
		);
		expect(res.stdout).not.toMatch(BOXES);
		expect(res.stdout).not.toContain('Successfully');
		expect(res.stdout).not.toContain('Using manually provided task data');
	});

	it('takes a bare title, with no description and no AI call (#1149)', () => {
		// No fake `claude` is installed, so an AI call would fail
		const res = addTask('Fix the login bug');

		expect(res.stderr).toBe('');
		expect(res.status).toBe(0);
		expect(res.stdout).toContain(
			'✓ Added task 3  Fix the login bug · medium priority'
		);
		const saved = JSON.parse(fs.readFileSync(tasksFile(), 'utf8'));
		expect(saved.master.tasks[2]).toMatchObject({
			title: 'Fix the login bug',
			description: ''
		});
	});

	it('takes --project from another folder (#1149)', () => {
		const res = spawnSync(
			process.execPath,
			[binPath, 'add-task', 'From elsewhere', '--project', project],
			{ cwd: work, encoding: 'utf8', timeout: 25000, env }
		);

		expect(res.stderr).toBe('');
		expect(res.status).toBe(0);
		const saved = JSON.parse(fs.readFileSync(tasksFile(), 'utf8'));
		expect(saved.master.tasks[2].title).toBe('From elsewhere');
	});

	it.skipIf(process.platform === 'win32')(
		'exits 0 without a stack trace when stdout closes early (#1017)',
		() => {
			// A second tag prints the [tag] header before the save; its EPIPE then
			// surfaces while add-task awaits the save instead of after the exit
			const file = JSON.parse(fs.readFileSync(tasksFile(), 'utf8'));
			fs.writeFileSync(
				tasksFile(),
				JSON.stringify({ ...file, other: createTasksFile().master })
			);

			// `true` exits without reading, so every line hits a closed pipe
			const res = spawnSync(
				'bash',
				[
					'-c',
					'"$0" "$1" add-task --title=Piped --description=d | true; exit "${PIPESTATUS[0]}"',
					process.execPath,
					binPath
				],
				{ cwd: project, encoding: 'utf8', timeout: 25000, env }
			);

			expect(res.stderr).not.toContain('EPIPE');
			expect(res.status).toBe(0);
			const saved = JSON.parse(fs.readFileSync(tasksFile(), 'utf8'));
			expect(
				saved.master.tasks.map((t: { title: string }) => t.title)
			).toContain('Piped');
		}
	);

	it('exits 1 and adds nothing for a dependency that does not exist (#710)', () => {
		const before = fs.readFileSync(tasksFile(), 'utf8');
		const res = addTask(
			'--title=Write the README',
			'--description=Setup, scripts and env vars',
			'--dependencies=1,9'
		);

		expect(res.status).toBe(1);
		expect(res.stderr).toContain("✗ Task 9 doesn't exist in tag 'master'");
		expect(res.stderr).toContain('Run taskgraph list to see task IDs');
		expect(res.stdout).not.toContain('Added task');
		expect(fs.readFileSync(tasksFile(), 'utf8')).toBe(before);
	});

	it('exits 1 and adds nothing for an unknown priority (#710)', () => {
		const before = fs.readFileSync(tasksFile(), 'utf8');
		const res = addTask(
			'--title=Write the README',
			'--description=Setup, scripts and env vars',
			'--priority=urgent'
		);

		expect(res.status).toBe(1);
		expect(res.stderr).toContain('✗ "urgent" isn\'t a priority');
		expect(res.stderr).toContain('Use high, medium or low');
		expect(fs.readFileSync(tasksFile(), 'utf8')).toBe(before);
	});

	it('keeps the dependencies you passed and marks the ones the AI added, within 80 columns', () => {
		const fake = installFakeClaude({
			projectDir: project,
			workDir: work,
			replies: [
				{
					object: {
						task: {
							title: 'Export bookmarks as a Netscape HTML file',
							description:
								'Download all bookmarks in the format browsers import.',
							details: 'Add GET /api/bookmarks/export that streams the file.',
							testStrategy: 'Import the file into Firefox and Chrome.',
							dependencies: [2]
						}
					}
				}
			]
		});
		env = { ...env, ...fake.env };

		const res = addTask('--prompt=Export bookmarks', '--dependencies=1');

		expect(res.status).toBe(0);
		expect(res.stdout).toContain(
			[
				'✓ Added task 3  Export bookmarks as a Netscape HTML file · medium priority',
				'  Depends on  1  Set up the database schema',
				'              2  Email and password sign-in  added by AI'
			].join('\n')
		);
		const saved = JSON.parse(
			fs.readFileSync(
				path.join(project, '.taskgraph', 'tasks', 'tasks.json'),
				'utf8'
			)
		);
		expect(
			saved.master.tasks.find((t: { id: string }) => t.id === '3').dependencies
		).toEqual(['1', '2']);
		expect(res.stdout).not.toMatch(BOXES);
		expect(res.stdout).not.toContain('Context Analysis');
		const lines = res.stdout.split('\n');
		expect(lines.filter((line) => line.startsWith('Next: '))).toHaveLength(1);
		expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(
			80
		);
	});
});
