import { describe, expect, it } from 'vitest';
import { formatNoteBlock } from '../../tasks/utils/notes.js';
import { mergeDetails } from './merge-details.js';
import { mergeTasksJson } from './merge-tasks-json.js';

const at = (minute: number) =>
	`2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
const note = (minute: number, text: string) =>
	formatNoteBlock(text, at(minute));
const lines = (...parts: string[]) => parts.join('\n');

const A = note(1, 'first');
const B = note(2, 'second');
const C = note(3, 'third');

describe('mergeDetails', () => {
	it.each([
		['an empty', ''],
		['a missing', undefined]
	])('keeps both first notes in time order from %s base', (_, base) => {
		expect(mergeDetails(base, B, A)).toEqual({ merged: lines(A, B) });
		expect(mergeDetails(base, A, B)).toEqual({ merged: lines(A, B) });
	});

	it('puts notes added after existing details in time order', () => {
		expect(mergeDetails('Plan', lines('Plan', A, C), lines('Plan', B))).toEqual(
			{ merged: lines('Plan', A, B, C) }
		);
	});

	it('keeps a note both sides have once', () => {
		expect(mergeDetails('', lines(A, B), lines(A, C))).toEqual({
			merged: lines(A, B, C)
		});
		// One side already merged the other: with and without earlier text
		expect(mergeDetails('Plan', lines('Plan', A), lines('Plan', A, B))).toEqual(
			{ merged: lines('Plan', A, B) }
		);
	});

	it('takes a hand edit from one side and the notes from both', () => {
		const merged = lines('New plan', A, B);

		expect(
			mergeDetails('Plan', lines('New plan', A), lines('Plan', B))
		).toEqual({ merged });
		expect(
			mergeDetails('Plan', lines('Plan', A), lines('New plan', B))
		).toEqual({ merged });
	});

	it('leaves out a note one side deleted and keeps the new one', () => {
		expect(mergeDetails(lines(A, B), B, lines(A, B, C))).toEqual({
			merged: lines(B, C)
		});
	});

	it('takes an edit to an existing note without a second copy', () => {
		const edited = note(1, 'first, corrected');

		expect(mergeDetails(A, lines(A, B), edited)).toEqual({
			merged: lines(edited, B)
		});
	});

	it('keeps text and notes when both sides appended text', () => {
		expect(
			mergeDetails('Plan', lines('Plan', 'Ours', B), lines('Plan', 'Theirs', A))
		).toEqual({ merged: lines('Plan', 'Ours', A, B, 'Theirs') });
	});

	it('reports only the text both sides rewrote, and still keeps both notes', () => {
		expect(mergeDetails('Plan', lines('Ours', A), lines('Theirs', B))).toEqual({
			merged: lines('Ours', A, B),
			clash: { ours: 'Ours', theirs: 'Theirs' }
		});
	});

	it('reports text both sides wrote where there was none', () => {
		expect(mergeDetails('', 'Ours', 'Theirs')).toEqual({
			merged: 'Ours',
			clash: { ours: 'Ours', theirs: 'Theirs' }
		});
	});
});

describe('mergeTasksJson notes', () => {
	const file = (details: string, subDetails: string) => ({
		master: {
			tasks: [
				{
					id: '1',
					title: 'One',
					status: 'pending',
					details,
					subtasks: [
						{ id: '1', title: 'Sub', status: 'pending', details: subDetails }
					]
				}
			],
			metadata: {}
		}
	});

	it('keeps both first notes on a task and on a subtask', () => {
		const { merged, conflicts } = mergeTasksJson(
			file('', ''),
			file(B, A),
			file(A, B)
		);

		expect(conflicts).toEqual([]);
		expect(merged).toEqual(file(lines(A, B), lines(A, B)));
	});
});
