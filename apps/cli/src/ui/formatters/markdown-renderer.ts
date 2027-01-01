/**
 * @fileoverview Draws markdown in the terminal from marked's tokens.
 *
 *   Ship **sign-in** first        ->  Ship sign-in first
 *   - Hash passwords with bcrypt        • Hash passwords with bcrypt
 *     - cost 12                           • cost 12
 */

import { createRequire } from 'node:module';
import { stripTerminalControls } from '@tm/core';
import chalk from 'chalk';
import Table from 'cli-table3';
import type { Token, Tokens } from 'marked';
import terminalLink from 'terminal-link';
import { sliceToWidth, textWidth, wrapLine } from '../layout/helpers.js';
import { TABLE_BORDER, theme } from '../theme.js';

// marked loads on first use, not at startup, which every command pays for
// (#248). require() keeps renderMarkdown synchronous.
const require = createRequire(import.meta.url);

export interface MarkdownOptions {
	breaks?: boolean;
	keepBackslashes?: boolean;
}

const INDENT = '  ';
/** Color codes and OSC 8 links, which take no room on screen */
const ESCAPE_SEQUENCE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matches escape sequences
	/(\u001b\[[\d;]*m|\u001b\]8;[^\u0007\u001b]*(?:\u0007|\u001b\\))/;

/** Source text, safe to print: entities decoded, then control characters out */
function plain(text: string): string {
	return stripTerminalControls(
		text
			.replace(/&lt;/g, '<')
			.replace(/&gt;/g, '>')
			.replace(/&quot;/g, '"')
			.replace(/&#39;/g, "'")
			.replace(/&amp;/g, '&')
	);
}

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ');

function renderLink({ href, tokens }: Tokens.Link): string {
	const url = plain(href);
	const text = renderInline(tokens) || url;
	return theme.brand(
		terminalLink(theme.brand.underline(text), url, {
			fallback: () =>
				text === url
					? theme.brand.underline(url)
					: `${text} (${theme.brand.underline(url)})`
		})
	);
}

/** Text inside a block, on one line apart from hard breaks */
function renderInline(tokens: Token[] = []): string {
	return (tokens as Tokens.Generic[])
		.map((token) => {
			switch (token.type) {
				case 'strong':
					return theme.text.bold(renderInline(token.tokens));
				case 'em':
					return theme.text.italic(renderInline(token.tokens));
				case 'del':
					return chalk.dim.strikethrough(renderInline(token.tokens));
				case 'codespan':
					return chalk.cyan(oneLine(stripTerminalControls(token.text)));
				case 'link':
					return renderLink(token as Tokens.Link);
				case 'image': {
					const title = token.title ? ` – ${token.title}` : '';
					return plain(`![${oneLine(token.text + title)}](${token.href})`);
				}
				case 'html':
					return theme.muted(oneLine(stripTerminalControls(token.raw)));
				case 'br':
					return '\n';
				default:
					return token.tokens
						? renderInline(token.tokens)
						: oneLine(plain(token.text ?? token.raw));
			}
		})
		.join('');
}

/** The first `width` columns of a word and the rest, escape sequences whole */
function splitWord(word: string, width: number): [string, string] {
	const parts = word.split(ESCAPE_SEQUENCE);
	let head = '';
	let room = width;
	for (const [i, part] of parts.entries()) {
		if (i % 2 === 1 || textWidth(part) <= room) {
			head += part;
			room -= i % 2 === 1 ? 0 : textWidth(part);
			continue;
		}
		// At least one character, so a wide one in a narrow column can't loop
		const cut =
			sliceToWidth(part, room) ||
			(room === width ? String.fromCodePoint(part.codePointAt(0) ?? 0) : '');
		return [head + cut, part.slice(cut.length) + parts.slice(i + 1).join('')];
	}
	return [head, ''];
}

/** Wrap at spaces, and split a word longer than a whole line */
function wrapText(text: string, width: number): string[] {
	return text.split('\n').flatMap((hardLine) => {
		const lines: string[] = [];
		let line = '';
		let used = 0;
		for (let word of hardLine.split(/[ \t]+/).filter(Boolean)) {
			const gap = used > 0 ? 1 : 0;
			if (used + gap + textWidth(word) <= width) {
				line += ' '.repeat(gap) + word;
				used += gap + textWidth(word);
				continue;
			}
			if (textWidth(word) > width && used + gap < width) {
				const [head, rest] = splitWord(word, width - used - gap);
				line += ' '.repeat(gap) + head;
				word = rest;
			}
			if (line) lines.push(line);
			while (textWidth(word) > width) {
				const [head, rest] = splitWord(word, width);
				lines.push(head);
				word = rest;
			}
			line = word;
			used = textWidth(word);
		}
		return line ? [...lines, line] : lines;
	});
}

function renderList(list: Tokens.List, width: number): string[] {
	const first = Number(list.start) || 1;
	const last = `${first + list.items.length - 1}.`;
	return list.items.flatMap((item, i) => {
		const marker = list.ordered
			? `${`${first + i}.`.padEnd(last.length)} `
			: '• ';
		const hang = ' '.repeat(marker.length);
		const checkbox = item.task ? `[${item.checked ? 'X' : ' '}] ` : '';
		const lines: string[] = [];
		for (const token of item.tokens) {
			if (token.type === 'list' && lines.length > 0) {
				const nested = renderList(token as Tokens.List, width - INDENT.length);
				lines.push(...nested.map((line) => INDENT + line));
				continue;
			}
			const start = lines.length === 0;
			const block = renderBlock(
				token,
				width - marker.length,
				start ? checkbox : ''
			);
			lines.push(
				...block.map((line, j) =>
					((start && j === 0 ? marker : hang) + line).trimEnd()
				)
			);
		}
		return lines.length > 0 ? lines : [(marker + checkbox).trimEnd()];
	});
}

function renderTable(table: Tokens.Table, width: number): string[] {
	const head = table.header.map((cell) => renderInline(cell.tokens));
	const draw = (options: Table.TableConstructorOptions = {}) => {
		const drawn = new Table({
			head,
			style: { head: ['bold'], border: TABLE_BORDER },
			...options
		});
		for (const row of table.rows) {
			drawn.push(row.map((cell) => renderInline(cell.tokens)));
		}
		return drawn.toString().split('\n');
	};
	const lines = draw();
	if (textWidth(lines[0]) <= width) return lines;
	const column = Math.floor((width - head.length - 1) / head.length);
	return draw({
		colWidths: head.map(() => Math.max(column, 3)),
		wordWrap: true
	});
}

/**
 * One block as lines at most `width` wide (code and wide tables can't wrap).
 * `checkbox` is set for a list item's own blocks: '' or its first block's
 * `[X] `. Their line breaks are joined, since task text wraps long items.
 */
function renderBlock(token: Token, width: number, checkbox?: string): string[] {
	const columns = Math.max(width, 1);
	switch (token.type) {
		case 'space':
		case 'def':
			return [];
		case 'heading':
			return wrapText(
				theme.text.bold((checkbox ?? '') + renderInline(token.tokens)),
				columns
			);
		case 'code':
			return stripTerminalControls(token.text)
				.split('\n')
				.map((line) => INDENT + chalk.cyan(line));
		case 'blockquote':
			return renderBlocks(token.tokens ?? [], columns - INDENT.length).map(
				(line) => (line ? INDENT + theme.muted.italic(line) : line)
			);
		case 'hr':
			return [theme.muted('-'.repeat(Math.max(columns - 1, 1)))];
		case 'list':
			return renderList(token as Tokens.List, columns);
		case 'table':
			return renderTable(token as Tokens.Table, columns);
		case 'html':
			return stripTerminalControls(token.raw)
				.trimEnd()
				.split('\n')
				.flatMap((line) => wrapLine(line, columns, ''))
				.map((line) => theme.muted(line));
		default: {
			const text = renderInline([token]);
			return wrapText(
				checkbox === undefined ? text : checkbox + text.replace(/\n/g, ' '),
				columns
			);
		}
	}
}

/** Blocks with a blank line between them */
function renderBlocks(tokens: Token[], width: number): string[] {
	return tokens
		.map((token) =>
			token.type === 'list'
				? renderBlock(token, width - INDENT.length).map((l) => INDENT + l)
				: renderBlock(token, width)
		)
		.filter((lines) => lines.length > 0)
		.flatMap((lines, i) => (i === 0 ? lines : ['', ...lines]));
}

/**
 * Render markdown for the terminal, with prose at most `columns` wide.
 * formatMarkdown in markdown-formatters.ts skips this for plain prose.
 */
export function renderMarkdown(
	markdown: string,
	columns: number,
	options: MarkdownOptions = {}
): string {
	const { Marked } = require('marked') as typeof import('marked');
	const marked = new Marked({ gfm: true, breaks: options.breaks ?? false });

	if (options.keepBackslashes) {
		marked.use({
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

	return renderBlocks(marked.lexer(markdown.trim()), columns).join('\n');
}
