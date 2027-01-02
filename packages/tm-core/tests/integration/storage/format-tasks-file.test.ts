/**
 * @fileoverview formatTasksFile against a real tasks.json (#1225): it
 * rewrites an older layout without changing a task, and with `check` only
 * says whether it would.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ERROR_CODES } from '../../../src/common/errors/taskgraph-error.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { formatTasksFile } from '../../../src/modules/storage/adapters/file-storage/format-tasks-file.js';

// The layout before 0.64.6: summary keys in metadata, id first
const OLD_LAYOUT = {
	master: {
		tasks: [
			{
				id: '1',
				title: 'Set up',
				status: 'done',
				dependencies: [],
				subtasks: [
					{
						id: '1',
						title: 'Init',
						status: 'done',
						dependencies: [],
						parentId: '1'
					}
				]
			}
		],
		metadata: {
			lastModified: '2026-01-01T00:00:00.000Z',
			taskCount: 1,
			completedCount: 1,
			created: '2026-01-01T00:00:00.000Z'
		}
	},
	feature: {
		tasks: [
			{
				id: '2',
				title: 'Build',
				status: 'pending',
				dependencies: ['1'],
				subtasks: []
			}
		],
		metadata: { lastModified: '2026-01-01T00:00:00.000Z', taskCount: 1 }
	}
};

describe('formatTasksFile', () => {
	let projectDir: string;
	let tasksPath: string;

	const read = () => fs.readFileSync(tasksPath, 'utf-8');
	const allTasks = async (storage: FileStorage) => ({
		master: await storage.loadTasks('master'),
		feature: await storage.loadTasks('feature')
	});

	beforeEach(() => {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-format-'));
		tasksPath = path.join(projectDir, '.taskgraph', 'tasks', 'tasks.json');
		fs.mkdirSync(path.dirname(tasksPath), { recursive: true });
		fs.writeFileSync(tasksPath, JSON.stringify(OLD_LAYOUT, null, 2));
	});

	afterEach(() => {
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('with check, reports an old layout and writes nothing', async () => {
		const before = read();

		const result = await formatTasksFile(projectDir, true);

		expect(result).toEqual({ path: tasksPath, changed: true });
		expect(read()).toBe(before);
	});

	it('rewrites every tag in the current layout without changing a task', async () => {
		const storage = new FileStorage(projectDir);
		const tasksBefore = await allTasks(storage);

		const result = await formatTasksFile(projectDir);

		expect(result.changed).toBe(true);
		const saved = JSON.parse(read());
		for (const tag of ['master', 'feature']) {
			expect(saved[tag].metadata).not.toHaveProperty('lastModified');
			expect(saved[tag].metadata).not.toHaveProperty('taskCount');
			expect(Object.keys(saved[tag].tasks[0]).at(-1)).toBe('id');
		}
		expect(saved.master.metadata.created).toBe('2026-01-01T00:00:00.000Z');
		expect(await allTasks(storage)).toEqual(tasksBefore);
	});

	it('reports a file already in the current layout as unchanged', async () => {
		await formatTasksFile(projectDir);
		const formatted = read();

		expect((await formatTasksFile(projectDir, true)).changed).toBe(false);
		expect((await formatTasksFile(projectDir)).changed).toBe(false);
		expect(read()).toBe(formatted);
	});

	it('refuses a project without tasks.json', async () => {
		fs.rmSync(tasksPath);

		await expect(formatTasksFile(projectDir, true)).rejects.toMatchObject({
			code: ERROR_CODES.NOT_FOUND
		});
		expect(fs.existsSync(tasksPath)).toBe(false);
	});

	it('refuses a key it would replace with an empty tag, and writes nothing', async () => {
		const content = JSON.stringify(
			{ ...OLD_LAYOUT, notes: 'keep me' },
			null,
			2
		);
		fs.writeFileSync(tasksPath, content);

		await expect(formatTasksFile(projectDir)).rejects.toMatchObject({
			code: ERROR_CODES.VALIDATION_ERROR
		});
		expect(read()).toBe(content);
	});

	it.each([
		['creating', (s: FileStorage) => s.createTag('new')],
		[
			'creating from a copy',
			(s: FileStorage) => s.createTag('new', { copyFrom: 'master' })
		],
		['copying', (s: FileStorage) => s.copyTag('master', 'new')],
		['renaming', (s: FileStorage) => s.renameTag('feature', 'new')]
	])('has nothing to change after %s a tag', async (_what, change) => {
		await formatTasksFile(projectDir);

		await change(new FileStorage(projectDir));

		expect((await formatTasksFile(projectDir, true)).changed).toBe(false);
	});

	it('has nothing to change after a tag is added to a missing file', async () => {
		fs.rmSync(tasksPath);

		await new FileStorage(projectDir).createTag('new');

		expect((await formatTasksFile(projectDir, true)).changed).toBe(false);
	});

	it('reads a file saved with a byte-order mark, and takes the mark out', async () => {
		const storage = new FileStorage(projectDir);
		const tasksBefore = await allTasks(storage);
		fs.writeFileSync(tasksPath, `\uFEFF${read()}`);

		expect(await allTasks(storage)).toEqual(tasksBefore);
		await formatTasksFile(projectDir);

		expect(read().startsWith('{')).toBe(true);
		expect(await allTasks(storage)).toEqual(tasksBefore);
	});

	it('with check, reports a formatted file checked out with CRLF as unchanged', async () => {
		await formatTasksFile(projectDir);
		fs.writeFileSync(tasksPath, read().replace(/\n/g, '\r\n'));

		expect((await formatTasksFile(projectDir, true)).changed).toBe(false);
	});
});
