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
import { stripVTControlCharacters } from 'node:util';
import { stripTerminalControls } from '@tm/core';
import chalk from 'chalk';
import type { MarkedExtension } from 'marked';
import type TurndownService from 'turndown';
import { wrapLine } from '../layout/helpers.js';
import { theme } from '../theme.js';

// marked and marked-terminal (with its syntax highlighter), and turndown, are
// loaded on first use, not at startup, where they cost every command about
// 0.2 s (#248). require() keeps formatMarkdown and toMarkdown synchronous.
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
	text.length > width
		? `${text.slice(0, Math.max(1, width - 1)).trimEnd()}…`
		: text;

/** Length on screen, not counting ANSI codes */
export const visibleLength = (text: string) =>
	stripVTControlCharacters(text).length;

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
 * marked-terminal reflows paragraphs but not list items, so long items
 * relied on the terminal's own wrap and lost their indent. Wrap them with
 * a hanging indent, and draw bullets as •. marked-terminal 8 prints
 * top-level lists flush left; indent them 2 spaces as 7 did.
 */
function wrapListItems(text: string, width: number): string {
	const lines: string[] = [];
	let inList = false;
	for (const line of text.split('\n')) {
		const plain = stripVTControlCharacters(line);
		const isItem = /^\s*(\* |\d+\. )/.test(plain);
		if (plain === '') inList = false;
		else if (isItem && plain === plain.trimStart()) inList = true;
		// marked-terminal 8 wraps items narrower than our indent allows;
		// rejoin its continuation lines and wrap them again below.
		if (inList && !isItem && lines.length > 0) {
			lines[lines.length - 1] += ` ${line.trimStart()}`;
		} else {
			lines.push(inList ? `  ${line}` : line);
		}
	}
	return lines
		.flatMap((line) => {
			const bulleted = line.replace(/^(\s*)\* /, '$1• ');
			const marker =
				stripVTControlCharacters(bulleted).match(/^(\s*)(•|\d+\.)\s+/);
			if (!marker || visibleLength(bulleted) <= width) return [bulleted];
			return wrapLine(bulleted, width, ' '.repeat(marker[0].length));
		})
		.join('\n');
}

/**
 * Text that markdown would print unchanged apart from wrapping: ASCII
 * letters, digits and plain punctuation, single spaces, no line that could
 * start a list, no URL (GFM turns `www.` and `https://` into styled links),
 * and no word longer than `columns` (marked-terminal splits those).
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

/** Plain prose wrapped as marked-terminal wraps it, without loading it */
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
 * markdown and HTML left as they are, so marked, marked-terminal and
 * turndown never load (#836). Prose wraps to `columns` under its own indent;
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

interface MarkdownOptions {
	breaks?: boolean;
	keepBackslashes?: boolean;
}

/**
 * Render markdown for the terminal, with every line at most `columns` wide.
 *
 * Plain prose, the common case for a task description, is wrapped directly:
 * marked-terminal and its syntax highlighter take about 0.1 s to load (#248).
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

/**
 * Render markdown for the terminal through marked-terminal, with every line
 * at most `columns` wide. {@link formatMarkdown} skips this for plain prose.
 */
export function renderMarkdown(
	markdown: string,
	columns: number,
	options: MarkdownOptions = {}
): string {
	const { Marked } = require('marked') as typeof import('marked');
	const { markedTerminal } =
		require('marked-terminal') as typeof import('marked-terminal');
	const renderer = new Marked({ gfm: true, breaks: options.breaks ?? false });

	renderer.use(
		markedTerminal({
			code: (code: string) =>
				code
					.split('\n')
					.map((line) => chalk.cyan(line))
					.join('\n'),
			blockquote: theme.muted.italic,
			html: theme.muted,
			heading: theme.text.bold,
			firstHeading: theme.text.bold,
			hr: theme.muted,
			listitem: theme.text,
			paragraph: theme.text,
			strong: theme.text.bold,
			em: theme.text.italic,
			codespan: chalk.cyan,
			del: chalk.dim.strikethrough,
			link: theme.brand,
			href: theme.brand.underline,
			showSectionPrefix: false,
			unescape: true,
			emoji: false,
			tab: 2,
			width: columns,
			reflowText: true
		}) as MarkedExtension
	);

	if (options.keepBackslashes) {
		renderer.use({
			tokenizer: {
				// Also one that ends a line, such as a shell command's: markdown
				// reads it as a line break and drops it
				escape(src) {
					const raw = /^\\(?:[!-/:-@[-`{-~]|(?=\n))/.exec(src)?.[0];
					return raw ? { type: 'escape', raw, text: raw } : undefined;
				}
			}
		});
	}

	const rendered = renderer.parse(markdown.trim(), { async: false }) as string;
	return wrapListItems(rendered.trimEnd(), columns);
}
