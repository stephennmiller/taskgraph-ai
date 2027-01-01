/**
 * @fileoverview `#3` and `TASK-3` name task 3 in every call that takes a
 * task ID from a person
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore, type TmCore } from '../../../src/tm-core.js';
import { makeTask } from '../github/fake-github.js';
import { seedTasks } from '../seed-tasks.js';

describe('task IDs as people type them', () => {
	let projectDir: string;
	let tmCore: TmCore;

	beforeEach(async () => {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-typed-ids-'));
		fs.mkdirSync(path.join(projectDir, '.taskgraph', 'tasks'), {
			recursive: true
		});
		await seedTasks(
			new FileStorage(projectDir),
			[makeTask('1'), makeTask('2'), makeTask('3')],
			'master'
		);
		tmCore = await createTmCore({ projectPath: projectDir });
	});

	afterEach(async () => {
		await tmCore.close();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('reads and changes the task the number names', async () => {
		const { tasks } = tmCore;

		await tasks.updateStatus('#1', 'in-progress');
		await tasks.updateTask({ id: 'TASK-1', title: 'Renamed' });
		await tasks.addNote('T1', 'hello');
		await tasks.addSubtask('#1', { title: 'Sub' } as never);

		const { task } = await tasks.get('task-1');
		expect(task).toMatchObject({
			id: '1',
			title: 'Renamed',
			status: 'in-progress'
		});
		expect(task?.details).toContain('hello');
		expect((await tasks.get('#1.1')).task?.title).toBe('Sub');
		const tree = await tasks.getDependencyTree({ rootId: '#1' });
		expect(tree.roots.map((node) => String(node.id))).toEqual(['1']);
	});

	it('names an unlinked task by its stored ID', async () => {
		await expect(tmCore.github.unlink('TASK-1')).rejects.toThrow(/^Task 1 /);
	});
});
