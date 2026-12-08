/**
 * @fileoverview tasks.json changes from two branches merge with plain git,
 * as GitHub merges a pull request, without the custom merge driver (#1209)
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '../../../src/common/types/index.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';

const TASKS_FILE = path.join('.taskgraph', 'tasks', 'tasks.json');

function task(id: string, fields: Partial<Task> = {}): Task {
	return {
		id,
		title: `Task ${id}`,
		description: `Description ${id}`,
		status: 'pending',
		priority: 'medium',
		dependencies: [],
		details: '',
		testStrategy: '',
		subtasks: [],
		...fields
	};
}

describe('tasks.json merges with plain git (#1209)', () => {
	let tempDir: string;
	let base: string;

	/** A project holding `contents` as its tasks.json */
	const project = (name: string, contents: string) => {
		const root = path.join(tempDir, name);
		fs.mkdirSync(path.join(root, '.taskgraph', 'tasks'), { recursive: true });
		fs.writeFileSync(path.join(root, TASKS_FILE), contents);
		return { root, storage: new FileStorage(root) };
	};
	const read = (root: string) =>
		fs.readFileSync(path.join(root, TASKS_FILE), 'utf8');

	/** `git merge-file` of the two sides over base: the merged text, or null on a conflict */
	const merge = (ours: string, theirs: string) => {
		const dir = fs.mkdtempSync(path.join(tempDir, 'merge-'));
		const files = { ours, base, theirs };
		for (const [name, text] of Object.entries(files))
			fs.writeFileSync(path.join(dir, name), text);
		const result = spawnSync(
			'git',
			['merge-file', '-p', '--diff3', 'ours', 'base', 'theirs'],
			{ cwd: dir, encoding: 'utf8' }
		);
		return result.status === 0 ? result.stdout : null;
	};

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taskgraph-merge-'));
		// A file an older build wrote: summary metadata, tasks ending in updatedAt
		const old = {
			master: {
				tasks: [
					task('1', { updatedAt: '2026-12-01T00:00:00.000Z' }),
					task('2', { updatedAt: '2026-12-01T00:00:00.000Z' })
				],
				metadata: {
					version: '1.0.0',
					lastModified: '2026-12-01T00:00:00.000Z',
					taskCount: 2,
					completedCount: 0,
					tags: ['master'],
					created: '2026-11-01T00:00:00.000Z'
				}
			}
		};
		const { root, storage } = project('start', JSON.stringify(old, null, 2));
		await storage.updateTaskStatus('1', 'in-progress');
		base = read(root);
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it('loads the older file and saves it without the summary keys', async () => {
		const { storage } = project('check', base);

		expect((await storage.loadTasks()).map((t) => t.id)).toEqual(['1', '2']);
		const metadata = JSON.parse(base).master.metadata;
		expect(metadata).not.toHaveProperty('lastModified');
		expect(metadata).not.toHaveProperty('taskCount');
		expect(metadata).not.toHaveProperty('completedCount');
		expect(metadata.created).toBe('2026-11-01T00:00:00.000Z');
	});

	it('merges edits to different tasks on each side', async () => {
		const ours = project('ours', base);
		const theirs = project('theirs', base);
		await ours.storage.updateTaskStatus('1', 'done');
		await theirs.storage.updateTaskStatus('2', 'in-progress');

		const merged = merge(read(ours.root), read(theirs.root));

		expect(merged).not.toBeNull();
		const statuses = JSON.parse(merged ?? '').master.tasks.map(
			(t: Task) => t.status
		);
		expect(statuses).toEqual(['done', 'in-progress']);
	});

	it('merges an edit to the last task with a task appended on the other side', async () => {
		const ours = project('ours', base);
		const theirs = project('theirs', base);
		await ours.storage.updateTaskStatus('2', 'done');
		await theirs.storage.appendTasks([task('3')]);

		const merged = merge(read(ours.root), read(theirs.root));

		expect(merged).not.toBeNull();
		const tasks: Task[] = JSON.parse(merged ?? '').master.tasks;
		expect(tasks.map((t) => [t.id, t.status])).toEqual([
			['1', 'in-progress'],
			['2', 'done'],
			['3', 'pending']
		]);
	});

	it('leaves tasks.json alone on both sides when github.progress is "github" (#1228)', async () => {
		const ours = project('ours', base);
		const theirs = project('theirs', base);
		const progress = (root: string) =>
			new FileStorage(root, () => [], 'github');
		await progress(ours.root).updateTaskStatus('1', 'done');
		await progress(theirs.root).updateTaskStatus('2', 'in-progress');
		await progress(theirs.root).claimNextTask('bob');

		expect(read(ours.root)).toBe(base);
		expect(read(theirs.root)).toBe(base);
		expect(merge(read(ours.root), read(theirs.root))).toBe(base);
		const statuses = async (root: string) =>
			(await progress(root).loadTasks()).map((t) => t.status);
		expect(await statuses(ours.root)).toEqual(['done', 'pending']);
		expect(await statuses(theirs.root)).toEqual(['in-progress', 'in-progress']);
	});
});
