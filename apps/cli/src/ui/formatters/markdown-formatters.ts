/**
 * @fileoverview Markdown and plain text wrapped to the terminal, shared by
 * the formatters that print text someone wrote: a research answer, a task's
 * description and details.
 *
 *   Hash passwords with bcrypt (cost 12). Store sessions in the sessions
 *   table with a 30-day sliding expiry.
 *   • Rate-limit sign-in attempts to 5 per minute per IP, and lock the
 *     account after 20 failed attempts
 */

import { createRequire } from 'node:module';
import { stripTerminalControls } from '@tm/core';
import type TurndownService from 'turndown';
import { sliceToWidth, textWidth, wrapLine } from '../layout/helpers.js';
import { theme } from '../theme.js';
import { type MarkdownOptions, renderMarkdown } from './markdown-renderer.js';

// turndown is loaded on first use, not at startup, which every command pays
// for (#248). require() keeps toMarkdown synchronous.
const require = createRequire(import.meta.url);

/**
 * Text from a task file, safe to print: escape sequences and other control
 * characters (which could move the cursor, clear the screen or retitle the
 * terminal) removed. Newlines and tabs stay. See stripTerminalControls in
 * @tm/core.
 */
export function terminalSafe(text: unknown): string {
	if (text === undefined || text === null) return '';
	return stripTerminalControls(String(text));
}

/** Cut `text` to `width` characters, ending with … when cut */
export const fit = (text: string, width: number) =>
	textWidth(text) > width
		? `${sliceToWidth(text, Math.max(1, width - 1)).trimEnd()}…`
		: text;

/** Length on screen, not counting ANSI codes */
export const visibleLength = textWidth;

/** Join facts with ` · `, starting a new line rather than splitting one */
export function joinFacts(
	facts: string[],
	width: number,
	separator = theme.muted(' · ')
): string[] {
	const lines: string[] = [];
	let line = '';
	for (const fact of facts) {
		const next = line ? `${line}${separator}${fact}` : fact;
		if (line && visibleLength(next) > width) {
			lines.push(line);
			line = fact;
		} else {
			line = next;
		}
	}
	if (line) lines.push(line);
	return lines;
}

/**
 * Text that markdown would print unchanged apart from wrapping: ASCII
 * letters, digits and plain punctuation, single spaces, no line that could
 * start a list, no URL (GFM turns `www.` and `https://` into styled links),
 * and no word longer than `columns` (renderMarkdown splits those).
 * Deliberately narrow: anything else goes through marked.
 */
function isPlainProse(text: string, columns: number): boolean {
	return (
		/^[A-Za-z0-9 .,;:?!'"()/\n-]*$/.test(text) &&
		!/ {2}|^[ \d-]/m.test(text) &&
		!/:\/\/|www\./i.test(text) &&
		text.split(/[ \n]/).every((word) => word.length <= columns)
	);
}

/** Plain prose wrapped as renderMarkdown wraps it, without loading marked */
function formatPlainProse(
	text: string,
	columns: number,
	breaks: boolean
): string {
	return text
		.trim()
		.split(/\n{2,}/)
		.map((paragraph) => {
			const lines = breaks
				? paragraph.split('\n')
				: [paragraph.replace(/ ?\n/g, ' ')];
			return lines
				.flatMap((line) => wrapLine(line.trim(), columns, ''))
				.join('\n');
		})
		.join('\n\n');
}

let turndownService: TurndownService | undefined;

/** HTML to markdown converter, created on first use */
function getTurndownService(): TurndownService {
	turndownService ??= new (require('turndown') as typeof TurndownService)({
		headingStyle: 'atx',
		codeBlockStyle: 'fenced',
		bulletListMarker: '-'
	});
	return turndownService;
}

// Tags tiptap writes. Anything else in angle brackets (`Promise<void>`, JSX,
// `<id>` placeholders) is markdown, which turndown would flatten (#983).
const HTML_TAG =
	/<\/?(?:p|h[1-6]|ul|ol|li|pre|code|br|div|blockquote|strong|em)(?=[\s/>])[^>]*>/i;

/** Whether text is HTML, ignoring code fences and code spans. */
export function isHtml(text: string): boolean {
	return HTML_TAG.test(
		text.replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g, '').replace(/`[^`\n]*`/g, '')
	);
}

/** Turn stored task text into markdown: HTML (tiptap) is converted. */
export function toMarkdown(content: string): string {
	if (!content) return '';

	// turndown decodes entities, so `&#27;[2J` becomes an escape sequence here
	return isHtml(content)
		? terminalSafe(getTurndownService().turndown(content))
		: content;
}

/**
 * Stored task text as written, for a reader on the other end of a pipe:
 * markdown and HTML left as they are, so marked and turndown never load
 * (#836). Prose wraps to `columns` under its own indent;
 * fenced code, indented code and table rows don't, so an agent copies a
 * command or a row as one line (#906). HTML entities stay encoded, so unlike
 * turndown's output they can't turn into escape sequences.
 */
export function formatRawText(content: string, columns: number): string {
	// The open fence's marker: only a bare fence line of the same character,
	// as long or longer, closes it (CommonMark), so ```js inside ``` is code
	let fence = '';
	return terminalSafe(content)
		.replace(/^\s*\n/, '')
		.trimEnd()
		.split('\n')
		.flatMap((line) => {
			if (fence) {
				const close = line.match(/^\s*(`{3,}|~{3,})\s*$/)?.[1];
				if (close?.[0] === fence[0] && close.length >= fence.length) fence = '';
				return [line];
			}
			const open = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
			if (open) fence = open;
			if (open || /^( {4}|\t)/.test(line) || line.trimStart().startsWith('|'))
				return [line];
			return wrapLine(line, columns, line.match(/^ */)?.[0] ?? '');
		})
		.join('\n');
}

/**
 * Render markdown for the terminal, with every line at most `columns` wide.
 *
 * Plain prose, the common case for a task description, is wrapped directly,
 * without loading marked (#248).
 *
 * @param options.breaks - Keep single newlines as line breaks, as task text
 *   written one item per line expects (markdown joins them by default)
 * @param options.keepBackslashes - Print `\\`, `\"`, `\.` and a line's last `\` as
 *   written, for task text that holds paths, regexes and shell commands
 *   (markdown drops the first backslash)
 */
export function formatMarkdown(
	markdown: string,
	columns: number,
	options: MarkdownOptions = {}
): string {
	if (isPlainProse(markdown, columns)) {
		return formatPlainProse(markdown, columns, options.breaks ?? false);
	}
	return renderMarkdown(markdown, columns, options);
}
