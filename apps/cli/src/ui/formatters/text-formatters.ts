/**
 * @fileoverview Counted words, and untrusted text as one line that fits
 */

import { stripTerminalControls } from '@tm/core';
import { sliceToWidth, textWidth } from '../layout/helpers.js';

/** `1 task`, `2 tasks` */
export const plural = (n: number, word: string, many = `${word}s`) =>
	`${n} ${n === 1 ? word : many}`;

/**
 * Task text or a git error as one plain line: escape sequences and control
 * characters out (printed raw, they could move the cursor, rewrite the
 * screen or disguise the text), whitespace collapsed
 */
const plain = (text: string) =>
	stripTerminalControls(text, { singleLine: true });

/** One line of task text, cut with `…` to fit `width` columns */
export const fit = (text: string, width: number) => {
	const clean = plain(text);
	return textWidth(clean) > width
		? `${sliceToWidth(clean, width - 1)}…`
		: clean;
};
