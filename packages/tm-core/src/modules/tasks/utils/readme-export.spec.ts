import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSubtask, createTask } from '../../../testing/task-fixtures.js';
import {
	mergeReadmeSection,
	renderReadmeTasks,
	writeReadmeExport
} from './readme-export.js';

const tasks = () => [
	createTask({ id: 1, title: 'Set up', status: 'done', priority: 'high' }),
	createTask({
		id: 2,
		title: 'Parser',
		status: 'pending',
		dependencies: ['1'],
		complexity: 6,
		subtasks: [
			createSubtask({ id: 1, title: 'Read', status: 'done', parentId: '2' }),
			createSubtask({ id: 2, title: 'Check', parentId: '2' })
		]
	})
];

describe('renderReadmeTasks', () => {
	it('counts every task and lists each one with its score', () => {
		const markdown = renderReadmeTasks(tasks());

		expect(markdown).toBe(
			[
				'1 of 2 tasks done',
				'',
				'| ID | Title | Status | Priority | Dependencies | Complexity |',
				'| :- | :- | :- | :- | :- | :- |',
				'| 1 | Set up | ✓&nbsp;done | high |  |  |',
				'| 2 | Parser | ○&nbsp;pending | medium | 1 | 6 |',
				''
			].join('\n')
		);
	});

	it('has no Complexity column when no task has a score', () => {
		const markdown = renderReadmeTasks([createTask({ id: 1, title: 'A' })]);

		expect(markdown).not.toContain('Complexity');
		expect(markdown).toContain('| 1 | A | ○&nbsp;pending | medium |  |\n');
	});

	it('counts every task but shows only the tasks a status list names', () => {
		const markdown = renderReadmeTasks(tasks(), {
			status: 'Pending, review',
			withSubtasks: true
		});

		expect(markdown).toContain('1 of 2 tasks done · showing pending, review\n');
		expect(markdown).not.toContain('| 1 | Set up');
		expect(markdown).toContain('| 2.1 | Read | ✓&nbsp;done |  |  |  |');
	});

	it('keeps a title in its cell and out of the export markers', () => {
		const markdown = renderReadmeTasks([
			createTask({
				id: 3,
				title: 'a | b\n<!-- TASKGRAPH_EXPORT_END -->'
			})
		]);

		expect(markdown).toContain(
			'| 3 | a \\| b &lt;!-- TASKGRAPH_EXPORT_END --> |'
		);
		expect(markdown).not.toContain('<!--');
	});
});

describe('mergeReadmeSection', () => {
	const section =
		'<!-- TASKGRAPH_EXPORT_START -->\nnew\n<!-- TASKGRAPH_EXPORT_END -->\n';

	it('replaces an earlier export and keeps the rest', () => {
		const readme =
			'# App\n<!-- TASKGRAPH_EXPORT_START -->\nold\n<!-- TASKGRAPH_EXPORT_END -->\nFooter\n';

		expect(mergeReadmeSection(readme, section, 'App')).toBe(
			`# App\n${section}\nFooter\n`
		);
	});

	it('refuses a start marker with no end marker after it', () => {
		// Appending would let the next sync delete "Notes" and "old"
		for (const readme of [
			'# App\n<!-- TASKGRAPH_EXPORT_START -->\nNotes\n',
			'# App\n<!-- TASKGRAPH_EXPORT_END -->\nNotes\n<!-- TASKGRAPH_EXPORT_START -->\nold\n'
		]) {
			expect(() => mergeReadmeSection(readme, section, 'App')).toThrow(
				'with no <!-- TASKGRAPH_EXPORT_END --> after it'
			);
		}
	});

	it('appends to a README without one, and starts a README when there is none', () => {
		expect(mergeReadmeSection('# App\n', section, 'App')).toBe(
			`# App\n\n${section}`
		);
		expect(mergeReadmeSection(null, section, 'App')).toBe(
			`# App\n\nThis project is managed using TaskGraph.\n\n\n${section}`
		);
	});
});

describe('writeReadmeExport', () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-readme-'));
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it('leaves README.md as it was when it has an orphan start marker', () => {
		const readme = '# App\n<!-- TASKGRAPH_EXPORT_START -->\nNotes\n';
		fs.writeFileSync(path.join(dir, 'README.md'), readme);

		expect(() =>
			writeReadmeExport(dir, tasks(), { projectName: 'App' })
		).toThrow('TASKGRAPH_EXPORT_END');
		expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe(readme);
	});

	it('writes README.md twice without repeating the section', () => {
		writeReadmeExport(dir, tasks(), { projectName: 'App' });
		const readmePath = writeReadmeExport(dir, tasks(), { projectName: 'App' });

		const readme = fs.readFileSync(readmePath, 'utf8');
		expect(readme.startsWith('# App\n')).toBe(true);
		expect(readme.match(/TASKGRAPH_EXPORT_START/g)).toHaveLength(1);
		// A blank line, or the marker would become a table row
		expect(readme).toMatch(/\|\n\n<!-- TASKGRAPH_EXPORT_END -->/);
		expect(readme).toContain('| 2 | Parser |');
	});

	it('writes through a symlinked README.md and keeps the link', () => {
		const real = path.join(dir, 'docs.md');
		fs.writeFileSync(real, '# App\n');
		fs.symlinkSync(real, path.join(dir, 'README.md'));

		writeReadmeExport(dir, tasks(), { projectName: 'App' });

		expect(fs.lstatSync(path.join(dir, 'README.md')).isSymbolicLink()).toBe(
			true
		);
		expect(fs.readFileSync(real, 'utf8')).toContain('| 2 | Parser |');
	});

	it('replaces a dangling README.md link instead of creating its target', () => {
		const missing = path.join(os.tmpdir(), `readme-missing-${process.pid}.md`);
		fs.symlinkSync(missing, path.join(dir, 'README.md'));

		writeReadmeExport(dir, tasks(), { projectName: 'App' });

		expect(fs.existsSync(missing)).toBe(false);
		expect(fs.lstatSync(path.join(dir, 'README.md')).isFile()).toBe(true);
	});

	it('refuses a README.md symlinked outside the project and leaves the target alone', () => {
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'readme-outside-'));
		const real = path.join(outside, 'notes.md');
		fs.writeFileSync(real, 'keep me\n');
		fs.symlinkSync(real, path.join(dir, 'README.md'));

		try {
			expect(() =>
				writeReadmeExport(dir, tasks(), { projectName: 'App' })
			).toThrow(/outside/);
			expect(fs.readFileSync(real, 'utf8')).toBe('keep me\n');
			expect(fs.readdirSync(outside)).toEqual(['notes.md']);
		} finally {
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});
});
