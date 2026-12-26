import { describe, expect, it } from 'vitest';
import {
	formatMergeConflicts,
	formatMergeDriverSetup,
	formatMergeDropped,
	formatMergeRenumbered
} from './merge-driver-formatters.js';

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

const TASKS_FILE = '.taskgraph/tasks/tasks.json';

describe('formatMergeRenumbered', () => {
	it('prints nothing when nothing was renumbered', () => {
		expect(formatMergeRenumbered([])).toBe('');
	});

	it('says what moved in one line, naming tags other than master', () => {
		const output = plain(
			formatMergeRenumbered(
				[
					{ tag: 'master', from: '3', to: '5' },
					{ tag: 'master', from: '1.2', to: '1.4' },
					{ tag: 'feature', from: '2', to: '3' },
					{ tag: 'feature', from: '4', to: '6' }
				],
				true,
				100
			)
		);

		expect(output).toBe(
			'✓ Merged tasks.json; renumbered incoming 3 → 5, 1.2 → 1.4 · feature: 2 → 3, 4 → 6'
		);
	});

	it('cuts a long list to the width with a count of the rest', () => {
		const rows = Array.from({ length: 30 }, (_, i) => ({
			tag: 'master',
			from: String(i + 10),
			to: String(i + 50)
		}));

		const output = plain(formatMergeRenumbered(rows, true, 80));

		expect(output.length).toBeLessThanOrEqual(80);
		expect(output).toMatch(
			/^✓ Merged tasks\.json; renumbered incoming 10 → 50, /
		);
		expect(output).toMatch(/, \+\d+ more$/);
	});

	it("names this branch's moved tasks apart from incoming ones", () => {
		const output = plain(
			formatMergeRenumbered(
				[
					{ tag: 'master', from: '2', to: '4', side: 'ours' },
					{ tag: 'master', from: '3', to: '5' }
				],
				true,
				80
			)
		);

		expect(output).toBe(
			'✓ Merged tasks.json; renumbered incoming 3 → 5; ours 2 → 4'
		);
	});

	it('is a plain note when the merge also conflicted', () => {
		const output = plain(
			formatMergeRenumbered([{ tag: 'master', from: '6', to: '7' }], false, 80)
		);

		expect(output).toBe('Renumbered incoming 6 → 7');
	});
});

describe('formatMergeDropped', () => {
	const rows = [
		{ tag: 'master', id: '5', dependency: '2' },
		{ tag: 'feature', id: '3.1', dependency: '1' }
	];

	it('prints nothing when nothing was dropped', () => {
		expect(formatMergeDropped([])).toBe('');
	});

	it('names each task and the removed task it depended on', () => {
		expect(plain(formatMergeDropped(rows, true, 100))).toBe(
			'✓ Merged tasks.json; dropped dependencies on removed tasks: 5 → 2 · feature: 3.1 → 1'
		);
	});

	it('is a note under the clashes when the merge also conflicted', () => {
		const output = plain(
			formatMergeConflicts(
				[
					{
						tag: 'master',
						id: '1',
						field: 'status',
						kind: 'changed-both',
						ours: 'done',
						theirs: 'review'
					}
				],
				TASKS_FILE,
				[],
				80,
				rows.slice(0, 1)
			)
		);

		expect(output.split('\n')).toEqual([
			"✗ 1 change to tasks.json clashes; kept this branch's value",
			'  1  status  done · incoming: review',
			'Dropped dependencies on removed tasks: 5 → 2',
			`Edit ${TASKS_FILE} to choose, then git add it`
		]);
	});
});

describe('formatMergeConflicts', () => {
	it('lists each clash with both values, then the fix', () => {
		const output = plain(
			formatMergeConflicts(
				[
					{
						tag: 'master',
						id: '3',
						field: 'status',
						kind: 'changed-both',
						ours: 'review',
						theirs: 'done'
					},
					{
						tag: 'master',
						id: '3.1',
						field: 'title',
						kind: 'changed-both',
						ours: 'Ours',
						theirs: 'Theirs'
					},
					{
						tag: 'feature',
						id: '7',
						field: '',
						kind: 'removed-ours',
						ours: undefined,
						theirs: {}
					}
				],
				TASKS_FILE,
				[{ tag: 'master', from: '6', to: '7' }],
				80
			)
		);

		expect(output.split('\n')).toEqual([
			"✗ 3 changes to tasks.json clash; kept this branch's values",
			'  3          status  review · incoming: done',
			'  3.1        title   Ours · incoming: Theirs',
			'  feature 7  removed here, changed on the incoming branch; kept it',
			'Renumbered incoming 6 → 7',
			`Edit ${TASKS_FILE} to choose, then git add it`
		]);
	});

	it('cuts both long values to the width and says how to see the incoming one', () => {
		const output = plain(
			formatMergeConflicts(
				[
					{
						tag: 'master',
						id: '12',
						field: 'details',
						kind: 'changed-both',
						ours: 'x'.repeat(200),
						theirs: 'y'.repeat(200)
					}
				],
				TASKS_FILE,
				[],
				80
			)
		);

		const lines = output.split('\n');
		expect(lines[0]).toBe(
			"✗ 1 change to tasks.json clashes; kept this branch's value"
		);
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
		expect(lines[1]).toMatch(/^  12  details  x+… · incoming: y+…$/);
		expect(lines.slice(2)).toEqual([
			`See the incoming file: git show :3:${TASKS_FILE}`,
			`Edit ${TASKS_FILE} to choose, then git add it`
		]);
	});

	it.each([
		['x'.repeat(200), 'done', /details  x+… · incoming: done$/],
		['done', 'y'.repeat(200), /details  done · incoming: y+…$/]
	])(
		'keeps a short value whole beside a long one',
		(ours, theirs, expected) => {
			const output = plain(
				formatMergeConflicts(
					[
						{
							tag: 'master',
							id: '1',
							field: 'details',
							kind: 'changed-both',
							ours,
							theirs
						}
					],
					TASKS_FILE,
					[],
					80
				)
			);

			const row = output.split('\n')[1];
			expect(row).toHaveLength(80);
			expect(row).toMatch(expected);
		}
	);

	it('labels tag-level clashes by tag', () => {
		const output = plain(
			formatMergeConflicts(
				[
					{
						tag: 'sprint',
						field: 'metadata.description',
						kind: 'changed-both',
						ours: 'A',
						theirs: 'B'
					}
				],
				TASKS_FILE,
				[],
				80
			)
		);

		expect(output.split('\n')[1]).toBe(
			'  tag sprint  metadata.description  A · incoming: B'
		);
	});

	it('names archive.json and how to free an ID the incoming branch archived', () => {
		const output = plain(
			formatMergeConflicts(
				[
					{
						tag: 'master',
						id: '9',
						field: '',
						kind: 'archived-theirs',
						ours: { id: 9 },
						theirs: { id: 9 }
					}
				],
				'.taskgraph/tasks/archive.json',
				[],
				80
			)
		);

		expect(output.split('\n')).toEqual([
			"✗ 1 change to archive.json clashes; kept this branch's value",
			'  9  archived on the incoming branch; this branch has another task 9',
			'Run taskgraph move --from=9 --to=<free ID>, then git add both files'
		]);
	});

	it('names the tag in the move hint outside master', () => {
		const output = plain(
			formatMergeConflicts(
				[
					{
						tag: 'feature',
						id: '9',
						field: '',
						kind: 'archived-theirs',
						ours: { id: 9 },
						theirs: { id: 9 }
					}
				],
				'.taskgraph/tasks/archive.json',
				[],
				80
			)
		);

		expect(output.split('\n').at(-1)).toBe(
			'Run taskgraph move --from=9 --to=<free ID> --tag=feature, then git add both files'
		);
	});
});

describe('formatMergeDriverSetup', () => {
	it('lists what it changed', () => {
		const output = plain(
			formatMergeDriverSetup({ attributes: 'created', config: 'set' })
		);

		expect(output.split('\n')).toEqual([
			'✓ Git now merges tasks.json by task',
			'  .gitattributes  routes tasks.json and archive.json to it; commit it',
			'  .git/config     turns it on here; each clone runs init --merge-driver'
		]);
	});

	it("names a merge setup it kept and how to use TaskGraph's instead", () => {
		const output = plain(
			formatMergeDriverSetup({ attributes: 'kept', config: 'kept' })
		);

		expect(output.split('\n')).toEqual([
			'! Kept your own tasks.json merge setup',
			"  .gitattributes  has its own tasks.json merge line; delete it for TaskGraph's",
			"  .git/config     merge.taskgraph.driver is yours; unset it for TaskGraph's"
		]);
		for (const line of output.split('\n')) {
			expect(line.length).toBeLessThanOrEqual(80);
		}
	});

	it('says so in one line when it was already set up', () => {
		expect(
			formatMergeDriverSetup({ attributes: 'unchanged', config: 'unchanged' })
		).toBe('The tasks.json merge driver is already set up');
	});
});
