/**
 * @fileoverview Three-way merge of a task's `details` for the Git merge
 * driver.
 *
 * `details` is text a person or a plan wrote plus the timestamped notes
 * commands append (`tasks/utils/notes.ts`). The two merge apart: the text as
 * one value, and each side's new notes by the time they were added. So the
 * first note on both branches, or a note on one and an edited text on the
 * other, is no clash (#1282).
 */

import { type NoteBlock, noteBlocks } from '../../tasks/utils/notes.js';

export interface DetailsMerge {
	merged: string;
	/** The text around the new notes, when both sides changed it differently */
	clash?: { ours: string; theirs: string };
}

export function mergeDetails(
	base: string | undefined,
	ours: string,
	theirs: string
): DetailsMerge {
	const original = base ?? '';
	// A note the base already has, edited or not, is part of the text
	const known = new Set(noteBlocks(original).map((note) => note.addedAt));
	const isNew = (note: NoteBlock) => !known.has(note.addedAt);
	const oursText = withoutNotes(ours, noteBlocks(ours).filter(isNew));
	const theirNotes = noteBlocks(theirs).filter(isNew);
	const theirsText = withoutNotes(theirs, theirNotes);

	if (oursText === theirsText || theirsText === original) {
		return { merged: addNotes(ours, theirNotes) };
	}
	if (oursText === original) {
		return { merged: addNotes(theirs, noteBlocks(ours).filter(isNew)) };
	}
	if (
		original !== '' &&
		oursText.startsWith(original) &&
		theirsText.startsWith(original)
	) {
		const both = ours + theirsText.slice(original.length);
		return { merged: addNotes(both, theirNotes) };
	}
	return {
		merged: addNotes(ours, theirNotes),
		clash: { ours: oursText, theirs: theirsText }
	};
}

/** `details` without `notes`, each with the newline `appendNote` put before it */
function withoutNotes(details: string, notes: NoteBlock[]): string {
	let text = '';
	let end = 0;
	for (const { start, block } of notes) {
		text += details.slice(end, start).replace(/\n$/, '');
		end = start + block.length;
	}
	return text + details.slice(end);
}

/** Put each note `details` lacks before the first later one, or at the end */
function addNotes(details: string, notes: NoteBlock[]): string {
	let result = details;
	for (const { block, addedAt } of notes) {
		const present = noteBlocks(result);
		if (present.some((note) => note.block === block)) continue;
		const later = present.find((note) => note.addedAt > addedAt);
		if (later) {
			const before = result.slice(0, later.start);
			result = `${before}${block}\n${result.slice(later.start)}`;
		} else {
			result = result ? `${result}\n${block}` : block;
		}
	}
	return result;
}
