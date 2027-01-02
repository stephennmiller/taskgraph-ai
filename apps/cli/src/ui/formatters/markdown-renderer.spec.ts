import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { textWidth } from '../layout/helpers.js';
import { type MarkdownOptions, renderMarkdown } from './markdown-renderer.js';

const lines = (markdown: string, columns = 40, options?: MarkdownOptions) =>
	stripVTControlCharacters(renderMarkdown(markdown, columns, options)).split(
		'\n'
	);

describe('renderMarkdown', () => {
	it('puts a blank line between blocks and drops the markup', () => {
		expect(
			lines('# Plan\nShip **sign-in** *first*.\n\n---\n\n> ~~quoted~~', 10)
		).toEqual([
			'Plan',
			'',
			'Ship',
			'sign-in',
			'first.',
			'',
			'---------',
			'',
			'  quoted'
		]);
	});

	it('nests lists, hangs wrapped items and lines up numbers', () => {
		expect(
			lines(
				'- one **two** three four\n  - nested `code`\n- [x] done\n- [ ] open\n\ntext\n\n9. nine\n10. ten',
				16
			)
		).toEqual([
			'  • one two',
			'    three four',
			'    • nested',
			'      code',
			'  • [X] done',
			'  • [ ] open',
			'',
			'text',
			'',
			'  9.  nine',
			'  10. ten'
		]);
	});

	// marked 17+ also puts the checkbox in the tokens, inside the paragraph here
	it('draws a checkbox once when blank lines separate the items', () => {
		expect(lines('- [x] done\n\n- [ ] open\n\n  more')).toEqual([
			'  • [X] done',
			'  • [ ] open',
			'    more'
		]);
	});

	it('joins the lines of a hard-wrapped list item, but not of a paragraph', () => {
		expect(
			lines('a\nb\n\n- one\n  two\n- three', 40, { breaks: true })
		).toEqual(['a', 'b', '', '  • one two', '  • three']);
	});

	// marked-terminal ran a code block into the item above it
	it('keeps the lines of a code block, also inside a list item', () => {
		const code = 'const  a = 1; // longer than the line\n\nrun(a);';
		expect(lines(`\`\`\`js\n${code}\n\`\`\``, 20)).toEqual([
			'  const  a = 1; // longer than the line',
			'  ',
			'  run(a);'
		]);
		expect(lines('- run:\n  ```sh\n  a\n  b\n  ```')).toEqual([
			'  • run:',
			'      a',
			'      b'
		]);
	});

	it('keeps text after a nested list below it', () => {
		expect(lines('- a\n  - b\n\n  after\n- - c')).toEqual([
			'  • a',
			'    • b',
			'    after',
			'  • • c'
		]);
	});

	it('starts at the number given, and nests under the item text', () => {
		expect(lines('0. a\n   - b\n1. c')).toEqual([
			'  0. a',
			'     • b',
			'  1. c'
		]);
	});

	it('draws a table, narrowed to fit', () => {
		const table = '| a | b |\n|---|---|\n| one | two `three` four five |';
		expect(lines(table)).toEqual([
			'┌─────┬─────────────────────┐',
			'│ a   │ b                   │',
			'├─────┼─────────────────────┤',
			'│ one │ two three four five │',
			'└─────┴─────────────────────┘'
		]);
		expect(lines(table, 21).every((line) => line.length <= 21)).toBe(true);
	});

	it('spells out links and images', () => {
		expect(
			lines('[docs](https://x.io/a+b) <https://x.io> ![logo](l.png "t")', 90)
		).toEqual(['docs (https://x.io/a+b) https://x.io ![logo – t](l.png)']);
	});

	it('splits a word longer than the line, by width on screen', () => {
		expect(lines(`**${'a'.repeat(25)}** b`, 10)).toEqual([
			'aaaaaaaaaa',
			'aaaaaaaaaa',
			'aaaaa b'
		]);
		const wide = lines(`- ${'日本語'.repeat(9)}`, 21);
		expect(wide.join('').replace(/[ •]/g, '')).toBe('日本語'.repeat(9));
		expect(wide.every((line) => textWidth(line) <= 21)).toBe(true);
		expect(lines('日本', 1)).toEqual(['日', '本']);
	});

	it('keeps backslashes when asked', () => {
		const text = 'Run C:\\\\temp \\"x\\" \\\nnext';
		expect(lines(text, 40, { keepBackslashes: true })).toEqual([
			'Run C:\\\\temp \\"x\\" \\ next'
		]);
		expect(lines(text)).toEqual(['Run C:\\temp "x"', 'next']);
	});

	it('decodes the basic entities once', () => {
		expect(lines('a &lt;b&gt; &amp;lt; &quot;c&#39;')).toEqual([
			'a <b> &lt; "c\''
		]);
	});

	// Task text can come from someone else's issue tracker
	it.each([
		'text \u001b[2J',
		'`code \u001b[2J`',
		'```\n\u001b[2J\n```',
		'<b>\u001b[2J</b>',
		'<div>\n\u001b[2J\n</div>',
		'[a](http://x.io/\u001b[2J)',
		'![a\u001b[2J](b)',
		'| \u001b[2J |\n|---|\n| \u009b2J |'
	])('never passes on an escape sequence: %j', (markdown) => {
		expect(renderMarkdown(markdown, 40)).not.toMatch(
			// biome-ignore lint/suspicious/noControlCharactersInRegex: looks for escape sequences
			/[\u001b\u009b](\[)?2J/
		);
	});
});
