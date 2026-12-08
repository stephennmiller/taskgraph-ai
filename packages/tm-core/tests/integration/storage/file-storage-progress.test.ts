/**
 * @fileoverview `github.progress: "github"` (#1228): FileStorage keeps
 * status, claims and the GitHub link in .taskgraph/progress.json and leaves
 * tasks.json to the plan
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '../../../src/common/types/index.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';

const TASKS_FILE = path.join('.taskgraph', 'tasks', 'tasks.json');
const PROGRESS_FILE = path.join('.taskgraph', 'progress.json');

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

describe('FileStorage with github.progress "github"', () => {
	let root: string;
	let storage: FileStorage;
	const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
	const progress = () => JSON.parse(read(PROGRESS_FILE)).master;

	beforeEach(async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'taskgraph-progress-'));
		storage = new FileStorage(root, () => [], 'github');
		const sub = {
			id: '1',
			parentId: '2',
			title: 'Sub',
			description: '',
			status: 'pending' as const,
			priority: 'medium' as const,
			dependencies: [],
			details: '',
			testStrategy: ''
		};
		await new FileStorage(root).appendTasks([
			task('1', { metadata: { github: { issue: 7 }, note: 'keep' } }),
			task('2', { subtasks: [sub] })
		]);
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('writes a status change to progress.json and leaves tasks.json byte-identical', async () => {
		const before = read(TASKS_FILE);
		const mtime = fs.statSync(path.join(root, TASKS_FILE)).mtimeMs;

		await storage.updateTaskStatus('1', 'in-progress');
		await storage.updateTaskStatus('2.1', 'done');

		expect(read(TASKS_FILE)).toBe(before);
		expect(fs.statSync(path.join(root, TASKS_FILE)).mtimeMs).toBe(mtime);
		expect(progress()['1']).toMatchObject({
			status: 'in-progress',
			metadata: { github: { issue: 7 } },
			pending: true
		});
		expect(progress()['2.1']).toMatchObject({ status: 'done', pending: true });
	});

	it('queues no GitHub write for a new link base alone, and keeps one already queued', async () => {
		const relink = (issue: number) =>
			storage.modifyTask('1', (t) => ({
				metadata: { ...t.metadata, github: { issue } }
			}));

		await relink(8);
		expect(progress()['1'].pending).toBeUndefined();

		await storage.updateTaskStatus('1', 'review');
		await relink(9);
		expect(progress()['1']).toMatchObject({
			metadata: { github: { issue: 9 } },
			pending: true
		});
	});

	it('reads tasks with progress.json laid over them, before the status filter', async () => {
		await storage.updateTaskStatus('1', 'review');

		const [one] = await storage.loadTasks('master', { status: 'review' });
		const sub = await storage.loadTask('2.1');

		expect(one.id).toBe('1');
		expect(one.metadata).toEqual({ github: { issue: 7 }, note: 'keep' });
		expect(sub?.status).toBe('pending');
		expect(await new FileStorage(root).loadTask('1')).toMatchObject({
			status: 'pending'
		});
	});

	it('puts claim keys in the cache, not tasks.json', async () => {
		const before = read(TASKS_FILE);

		const claim = await storage.claimNextTask('alice');

		expect(claim?.task.id).toBe('1');
		expect(read(TASKS_FILE)).toBe(before);
		expect(progress()['1'].metadata).toMatchObject({ claimedBy: 'alice' });
		expect((await storage.loadTask('1'))?.metadata).toMatchObject({
			claimedBy: 'alice',
			note: 'keep'
		});
	});

	it('writes plan changes to tasks.json with the frozen progress fields', async () => {
		await storage.updateTaskStatus('1', 'in-progress');

		await storage.modifyTask('1', () => ({ title: 'Renamed' }));
		const [added] = await storage.appendTasks([
			task('3', { status: 'in-progress' })
		]);
		await storage.updateTaskStatus(added.id, 'done');

		const stored: Task[] = JSON.parse(read(TASKS_FILE)).master.tasks;
		expect(stored.map((t) => [t.id, t.title, t.status])).toEqual([
			['1', 'Renamed', 'pending'],
			['2', 'Task 2', 'pending'],
			[added.id, 'Task 3', 'pending']
		]);
		expect((await storage.loadTasks()).map((t) => t.status)).toEqual([
			'in-progress',
			'pending',
			'done'
		]);
	});

	it('drops the cache entry of a removed task', async () => {
		await storage.updateTaskStatus('1', 'done');

		await storage.deleteTask('1');

		expect(progress()).not.toHaveProperty('1');
	});

	it("moves a renamed tag's progress with it", async () => {
		await storage.updateTaskStatus('1', 'done');

		await storage.renameTag('master', 'v2');

		const all = JSON.parse(read(PROGRESS_FILE));
		expect(all).not.toHaveProperty('master');
		expect((await storage.loadTask('1', 'v2'))?.status).toBe('done');
	});

	it("copies a tag's statuses but not its links and claims", async () => {
		await storage.claimNextTask('alice');
		await storage.updateTaskStatus('2.1', 'done');

		await storage.copyTag('master', 'copy');
		await storage.createTag('made', { copyFrom: 'master' });

		for (const tag of ['copy', 'made']) {
			const [one, two] = await storage.loadTasks(tag);
			expect(one.status).toBe('in-progress');
			expect(one.metadata).toEqual({ note: 'keep' });
			expect(two.subtasks?.[0].status).toBe('done');
		}
		expect((await storage.loadTask('1'))?.metadata).toMatchObject({
			claimedBy: 'alice'
		});
	});

	it("drops a deleted tag's progress", async () => {
		await storage.createTag('feat', { copyFrom: 'master' });
		await storage.updateTaskStatus('1', 'done', 'feat');

		await storage.deleteTag('feat');

		expect(JSON.parse(read(PROGRESS_FILE))).not.toHaveProperty('feat');
	});

	it('runs mutateTags on the overlaid tasks and keeps progress keyed to the tasks it belongs to', async () => {
		await storage.updateTaskStatus('2.1', 'done');
		await storage.claimNextTask('alice');
		const before = read(TASKS_FILE);

		// As expand --force does: replace task 2's subtasks with a fresh one
		const seen = await storage.mutateTags((tags) => {
			const tasks = tags.get('master') ?? [];
			const statuses = tasks.map((t) => t.status);
			const two = tasks.find((t) => t.id === '2');
			if (two?.subtasks?.[0]) {
				two.subtasks = [
					{ ...two.subtasks[0], title: 'New', status: 'pending' }
				];
			}
			return { changed: ['master'], result: statuses };
		});

		expect(seen).toEqual(['in-progress', 'done']);
		expect((await storage.loadTask('2.1'))?.status).toBe('pending');
		expect((await storage.loadTask('1'))?.metadata).toMatchObject({
			claimedBy: 'alice'
		});
		const stored: Task[] = JSON.parse(read(TASKS_FILE)).master.tasks;
		expect(stored.map((t) => t.status)).toEqual(['pending', 'pending']);
		expect(stored[1].subtasks?.[0].title).toBe('New');
		expect(read(TASKS_FILE)).not.toBe(before);
	});

	it("moves a task's progress with it to another tag", async () => {
		await storage.updateTaskStatus('1', 'review');

		await storage.mutateTags((tags) => {
			const master = tags.get('master') ?? [];
			tags.set(
				'master',
				master.filter((t) => t.id !== '1')
			);
			tags.set(
				'feature',
				master.filter((t) => t.id === '1')
			);
			return { changed: ['master', 'feature'], result: undefined };
		});

		expect((await storage.loadTask('1', 'feature'))?.status).toBe('review');
		expect(progress()).not.toHaveProperty('1');
		expect(JSON.parse(read(TASKS_FILE)).feature.tasks[0].status).toBe(
			'pending'
		);
	});

	it('leaves progress.json alone in mode file', async () => {
		await new FileStorage(root).updateTaskStatus('1', 'done');

		expect(fs.existsSync(path.join(root, PROGRESS_FILE))).toBe(false);
		expect(JSON.parse(read(TASKS_FILE)).master.tasks[0].status).toBe('done');
	});
});
