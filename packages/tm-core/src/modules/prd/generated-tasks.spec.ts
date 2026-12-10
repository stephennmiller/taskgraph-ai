import { describe, expect, it } from 'vitest';
import {
	addFileDependencies,
	formatExistingTaskList,
	type GeneratedTaskText,
	numberGeneratedTasks
} from './generated-tasks.js';

const raw = (id: number, dependencies: number[] = []) => ({ id, dependencies });

describe('numberGeneratedTasks', () => {
	it('numbers tasks from startId in the order the model returned them', () => {
		const result = numberGeneratedTasks([raw(1), raw(2, [1]), raw(3, [1, 2])], {
			promptStartId: 1,
			startId: 1,
			existingIds: []
		});

		expect(result).toEqual([
			{ id: 1, dependencies: [] },
			{ id: 2, dependencies: [1] },
			{ id: 3, dependencies: [1, 2] }
		]);
	});

	it('keeps a dependency on an existing task below promptStartId', () => {
		// Tag has tasks 1-10; the model numbered the new tasks from 11
		const result = numberGeneratedTasks([raw(11, [3]), raw(12, [11, 5])], {
			promptStartId: 11,
			startId: 11,
			existingIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
		});

		expect(result).toEqual([
			{ id: 11, dependencies: [3] },
			{ id: 12, dependencies: [11, 5] }
		]);
	});

	it('renumbers new tasks without moving dependencies on existing tasks', () => {
		// Task 11 was added while the model ran, so the new tasks start at 12
		const result = numberGeneratedTasks([raw(11, [3]), raw(12, [11, 3])], {
			promptStartId: 11,
			startId: 12,
			existingIds: [1, 2, 3, 11]
		});

		expect(result).toEqual([
			{ id: 12, dependencies: [3] },
			{ id: 13, dependencies: [12, 3] }
		]);
	});

	it('reads every ID as a new task when the model numbered from 1', () => {
		const result = numberGeneratedTasks([raw(1), raw(2, [1]), raw(3, [2])], {
			promptStartId: 11,
			startId: 11,
			existingIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
		});

		expect(result).toEqual([
			{ id: 11, dependencies: [] },
			{ id: 12, dependencies: [11] },
			{ id: 13, dependencies: [12] }
		]);
	});

	it('maps a model ID from 1 to the new task when no existing task has it', () => {
		const result = numberGeneratedTasks([raw(1), raw(2, [1])], {
			promptStartId: 4,
			startId: 4,
			existingIds: [2, 3]
		});

		expect(result[1]).toEqual({ id: 5, dependencies: [4] });
	});

	it('drops a dependency on a task that is gone, unknown, or not lower', () => {
		const result = numberGeneratedTasks([raw(4, [2, 9, 5]), raw(5, [5])], {
			promptStartId: 4,
			startId: 4,
			// Task 2 was deleted while the model ran
			existingIds: [1, 3]
		});

		expect(result).toEqual([
			{ id: 4, dependencies: [] },
			{ id: 5, dependencies: [] }
		]);
	});

	it('lists each dependency once', () => {
		const result = numberGeneratedTasks([raw(3), raw(4, [1, 3, 1, 3])], {
			promptStartId: 3,
			startId: 3,
			existingIds: ['1', '2']
		});

		expect(result[1].dependencies).toEqual([1, 3]);
	});
});

describe('formatExistingTaskList', () => {
	it('lists each task as its ID and title, one per line', () => {
		expect(
			formatExistingTaskList([
				{ id: 1, title: 'Set up the repo' },
				{ id: 2, title: 'Add  login\nform' }
			])
		).toBe('- 1: Set up the repo\n- 2: Add login form');
	});

	it('keeps the highest IDs and says how many were left out', () => {
		const tasks = Array.from({ length: 5 }, (_, i) => ({
			id: i + 1,
			title: `Task ${i + 1}`
		}));

		expect(formatExistingTaskList(tasks, 2)).toBe(
			'- 4: Task 4\n- 5: Task 5\n(3 earlier tasks not listed)'
		);
	});

	it('is empty for a tag with no tasks', () => {
		expect(formatExistingTaskList([])).toBe('');
	});
});

describe('addFileDependencies (#1185)', () => {
	const creates = (...paths: string[]) =>
		paths.map((path) => ({ path, action: 'create' }));
	// The linter PRD from the issue: a document model, an engine, then rules
	// that "can be built in any order and in parallel"
	const linter = (task6: GeneratedTaskText): GeneratedTaskText[] => [
		{ files: creates('src/document.ts') },
		{ files: creates('src/engine.ts') },
		{ files: creates('src/rules/headings.ts') },
		{ files: creates('src/rules/lists.ts') },
		{
			details: 'Flag lines longer than the configured limit.',
			files: creates('src/rules/line-length.ts')
		},
		task6
	];
	const ids = (deps: number[][]) =>
		deps.map((dependencies, i) => ({ id: i + 1, dependencies }));
	const run = (
		tasks: GeneratedTaskText[],
		deps: number[][],
		warn = (_: string) => {}
	) => {
		const numbered = ids(deps);
		addFileDependencies(tasks, numbered, warn);
		return numbered.map((t) => t.dependencies);
	};

	it('adds the task that creates a file named in the test strategy', () => {
		const deps = run(
			linter({
				testStrategy:
					'A # line inside a fence is not reported by src/rules/headings.ts as heading-increment.',
				files: creates('src/fences.ts')
			}),
			[[], [1], [1, 2], [1, 2], [1, 2], [1, 2]]
		);

		expect(deps[5]).toEqual([1, 2, 3]);
	});

	it("leaves tasks the PRD made independent alone when their text names no other task's file", () => {
		const deps = run(linter({ details: 'Skip fenced code.' }), [
			[],
			[1],
			[1, 2],
			[1, 2],
			[1, 2],
			[1, 2]
		]);

		expect(deps[4]).toEqual([1, 2]);
		expect(deps[5]).toEqual([1, 2]);
	});

	it('reads details and acceptance criteria, and a file name only one task creates', () => {
		const deps = run(
			[
				{ files: creates('src/document.ts') },
				{ files: creates('src/rules/headings.ts') },
				{
					details: 'Register it next to `headings.ts`.',
					acceptanceCriteria: ['src/document.ts parses the fixture']
				}
			],
			[[], [], []]
		);

		expect(deps[2]).toEqual([2, 1]);
	});

	it('adds nothing already reached through another dependency', () => {
		const deps = run(
			[
				{ files: creates('src/document.ts') },
				{ files: creates('src/engine.ts') },
				{ testStrategy: 'Run src/engine.ts on a src/document.ts fixture.' }
			],
			[[], [1], []]
		);

		expect(deps[2]).toEqual([2]);
	});

	it('warns, without adding, when a later task creates the file', () => {
		const warnings: string[] = [];
		const deps = run(
			[
				{ testStrategy: 'Lint with src/rules/headings.ts.' },
				{ files: creates('src/rules/headings.ts') }
			],
			[[], []],
			(message) => warnings.push(message)
		);

		expect(deps).toEqual([[], []]);
		expect(warnings).toEqual([
			'Task 1 names src/rules/headings.ts, which task 2 creates later; task 1 may need to come after it'
		]);
	});

	it("ignores longer paths, shared file names, modified files and the task's own files", () => {
		const deps = run(
			[
				{ files: creates('src/a/index.ts', 'src/document.ts') },
				{
					files: [
						...creates('src/b/index.ts'),
						{ path: 'src/cli.ts', action: 'modify' }
					]
				},
				{
					details:
						'Touch index.ts, lib/src/document.ts, src/document.tsx and src/cli.ts.',
					files: creates('src/own.ts')
				},
				{ details: 'Uses src/own.ts.', files: creates('src/own.ts') }
			],
			[[], [], [], []]
		);

		expect(deps).toEqual([[], [], [], [3]]);
	});

	it('ignores a created path with no name in it, such as ./', () => {
		const deps = run(
			[
				{ files: creates('./', '.') },
				{ details: 'Build the API (later).' },
				{ testStrategy: 'Run it .' }
			],
			[[], [], []]
		);

		expect(deps).toEqual([[], [], []]);
	});
});
