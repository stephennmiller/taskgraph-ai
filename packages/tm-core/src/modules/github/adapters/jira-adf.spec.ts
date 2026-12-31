import { describe, expect, it } from 'vitest';
import { type AdfNode, adfToMarkdown, markdownToAdf } from './jira-adf.js';

const text = (
	value: string,
	...marks: NonNullable<AdfNode['marks']>
): AdfNode => ({
	type: 'text',
	text: value,
	...(marks.length > 0 && { marks })
});
const paragraph = (...content: AdfNode[]): AdfNode => ({
	type: 'paragraph',
	content
});

describe('markdownToAdf', () => {
	it('converts what push writes: text, headings, checklists', () => {
		const body =
			'Do it\nnow\n\nBlocked by PROJ-1\n\n### Subtasks\n- [x] 1.1 One\n- [ ] 1.2 Two';

		expect(markdownToAdf(body).content).toEqual([
			paragraph(text('Do it'), { type: 'hardBreak' }, text('now')),
			paragraph(text('Blocked by PROJ-1')),
			{ type: 'heading', attrs: { level: 3 }, content: [text('Subtasks')] },
			{
				type: 'taskList',
				attrs: { localId: '3' },
				content: [
					{
						type: 'taskItem',
						attrs: { localId: '1', state: 'DONE' },
						content: [text('1.1 One')]
					},
					{
						type: 'taskItem',
						attrs: { localId: '2', state: 'TODO' },
						content: [text('1.2 Two')]
					}
				]
			}
		]);
	});

	it('converts code, links and emphasis inside a line', () => {
		expect(
			markdownToAdf(
				'Run `npm *x*`, see [docs](https://a.test/b) or https://c.test/d. **Now** *ok* snake_case_x 2 * 3 * 4'
			).content
		).toEqual([
			paragraph(
				text('Run '),
				text('npm *x*', { type: 'code' }),
				text(', see '),
				text('docs', { type: 'link', attrs: { href: 'https://a.test/b' } }),
				text(' or '),
				text('https://c.test/d', {
					type: 'link',
					attrs: { href: 'https://c.test/d' }
				}),
				text('. '),
				text('Now', { type: 'strong' }),
				text(' '),
				text('ok', { type: 'em' }),
				text(' snake_case_x 2 * 3 * 4')
			)
		]);
	});

	it('leaves other link schemes as text', () => {
		expect(markdownToAdf('[x](javascript:alert(1))').content).toEqual([
			paragraph(text('[x](javascript:alert(1))'))
		]);
	});

	// Jira refuses a text node without text
	it.each([
		'',
		'\n\n',
		'```\n```',
		'```\nunclosed',
		'- [ ] \n-  ',
		'#',
		'# \n****',
		'  - deep\n- shallow',
		'- a\n  - b\n    - c\n- [ ] d\n1. e',
		'- [ ] a\n  - [x] b\n  more'
	])('makes no empty text node of %j, and ends', (markdown) => {
		expect(JSON.stringify(markdownToAdf(markdown))).not.toContain('"text":""');
	});
});

describe('adfToMarkdown', () => {
	it.each([
		'Do it\nnow\n\n### Subtasks\n\n- [x] 1.1 One\n- [ ] 1.2 Two',
		'- a\n- b `c`\n  - d **e**\n  - f\n- g',
		'3. a\n4. b',
		'```ts\nconst a = [1];\n\n  b();\n```',
		'See [docs](https://a.test/b) and https://c.test/d'
	])('gives back %j', (markdown) => {
		expect(adfToMarkdown(markdownToAdf(markdown))).toBe(markdown);
	});

	it('gives the text of nodes only Jira writes', () => {
		expect(
			adfToMarkdown({
				type: 'doc',
				content: [
					{
						type: 'panel',
						content: [
							paragraph(
								{ type: 'mention', attrs: { text: '@Jane' } },
								text(' see '),
								{ type: 'inlineCard', attrs: { url: 'https://a.test' } }
							)
						]
					},
					{ type: 'somethingNew', content: [paragraph(text('kept'))] },
					{ type: 'mediaSingle' }
				]
			})
		).toBe('@Jane see https://a.test\n\nkept');
		expect(adfToMarkdown(null)).toBe('');
	});
});
