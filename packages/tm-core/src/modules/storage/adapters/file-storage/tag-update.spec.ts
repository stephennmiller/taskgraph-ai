import { describe, expect, it } from 'vitest';
import type { Task } from '../../../../common/types/index.js';
import { FormatHandler } from './format-handler.js';
import {
	applyTagUpdate,
	buildTagMetadata,
	mutateTagsIn
} from './tag-update.js';

const task = { id: '1', title: 'A', status: 'pending' } as unknown as Task;
const prdSections = { 'docs/prd.md': { overview: 'abc' } };

describe('applyTagUpdate', () => {
	it('keeps metadata other writers stored on the tag', () => {
		const existing = {
			master: {
				tasks: [],
				metadata: { created: '2025-01-01', taskCount: 0, prdSections }
			},
			feature: { tasks: [], metadata: {} }
		};

		const saved = applyTagUpdate(
			new FormatHandler(),
			existing,
			'master',
			[task],
			buildTagMetadata('master')
		);

		expect(saved.master.metadata).toMatchObject({
			created: '2025-01-01',
			prdSections
		});
	});

	it('drops the summary keys older builds wrote, which conflicted in git (#1209)', () => {
		const existing = {
			tasks: [],
			metadata: {
				lastModified: '2026-12-06T21:38:22.504Z',
				taskCount: 9,
				completedCount: 3,
				created: '2025-01-01'
			}
		};

		const saved = applyTagUpdate(
			new FormatHandler(),
			existing,
			'feature',
			[task],
			buildTagMetadata('feature')
		);

		for (const metadata of [saved.master.metadata, saved.feature.metadata]) {
			expect(metadata).not.toHaveProperty('lastModified');
			expect(metadata).not.toHaveProperty('taskCount');
			expect(metadata).not.toHaveProperty('completedCount');
		}
		expect(saved.master.metadata.created).toBe('2025-01-01');
	});

	it('drops the summary keys on a mutateTags write too (#1209)', async () => {
		const existing = {
			master: {
				tasks: [task],
				metadata: {
					lastModified: '2026-12-06T21:38:22.504Z',
					taskCount: 9,
					completedCount: 3,
					created: '2025-01-01'
				}
			}
		};

		const { data } = await mutateTagsIn(
			new FormatHandler(),
			existing,
			(tags) => {
				tags.set('master', [{ ...task, title: 'B' }]);
				return { changed: ['master'], result: undefined };
			}
		);

		expect(data.master.metadata).not.toHaveProperty('lastModified');
		expect(data.master.metadata).not.toHaveProperty('taskCount');
		expect(data.master.metadata).not.toHaveProperty('completedCount');
		expect(data.master.metadata.created).toBe('2025-01-01');
	});

	it('writes task and subtask keys in a fixed order ending with id (#1209)', () => {
		const stored = {
			updatedAt: '2026-12-07',
			id: 9,
			zeta: 1,
			status: 'pending',
			title: 'A',
			subtasks: [{ createdAt: '2026-12-01', id: 1, title: 'S', alpha: 2 }]
		} as unknown as Task;

		const saved = applyTagUpdate(
			new FormatHandler(),
			{ tasks: [] },
			'master',
			[stored],
			buildTagMetadata('master')
		);

		expect(Object.keys(saved.tasks[0])).toEqual([
			'title',
			'status',
			'dependencies',
			'zeta',
			'subtasks',
			'updatedAt',
			'id'
		]);
		expect(Object.keys(saved.tasks[0].subtasks[0])).toEqual([
			'title',
			'alpha',
			'createdAt',
			'parentId',
			'id'
		]);
	});

	it('keeps them in the single-tag format too', () => {
		const saved = applyTagUpdate(
			new FormatHandler(),
			{ tasks: [], metadata: { prdSections } },
			'master',
			[task],
			buildTagMetadata('master')
		);

		expect(saved.metadata).toMatchObject({ tags: ['master'], prdSections });
	});

	it("does not give master the new tag's metadata when the single-tag file has none", () => {
		const saved = applyTagUpdate(
			new FormatHandler(),
			{ tasks: [task] },
			'feature',
			[task],
			{ ...buildTagMetadata('feature'), prdSections } as any
		);

		expect(saved.master.metadata.prdSections).toBeUndefined();
		expect(saved.master.metadata).toMatchObject({ tags: ['master'] });
		expect(saved.feature.metadata.prdSections).toEqual(prdSections);
	});

	it('copies a __proto__ key from the file as data, without touching prototypes', () => {
		const existing = JSON.parse(
			'{"tasks":[],"metadata":{"__proto__":{"polluted":true},"note":"kept"}}'
		);

		const saved = applyTagUpdate(
			new FormatHandler(),
			existing,
			'master',
			[task],
			buildTagMetadata('master')
		);

		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(Object.getPrototypeOf(saved.metadata)).toBe(Object.prototype);
		expect(saved.metadata.polluted).toBeUndefined();
		expect(saved.metadata.note).toBe('kept');
	});
});
