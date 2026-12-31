/**
 * @fileoverview Issue bodies between Markdown and Atlassian Document Format
 * (ADF), which Jira's v3 API uses. To ADF: what issue-renderer writes and the
 * Markdown people put in descriptions; anything else stays as plain text.
 * Back to Markdown: for the details of an imported task.
 */

export interface AdfNode {
	type: string;
	text?: string;
	attrs?: Record<string, unknown>;
	marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
	content?: AdfNode[];
}

export interface AdfDoc extends AdfNode {
	type: 'doc';
	version: 1;
	content: AdfNode[];
}

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*$/;
const ITEM = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
const CHECKBOX = /^\[([ xX])\]\s+(.*)$/;

/** `code`, [text](url), a bare URL, **bold** or *italic* */
const INLINE =
	/`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>]*[^\s<>.,;:!?)'"])|\*\*(\S(?:.*?\S)?)\*\*|\*([^\s*](?:[^*]*[^\s*])?)\*/g;

const text = (value: string, mark?: AdfNode['marks']): AdfNode[] =>
	value ? [{ type: 'text', text: value, ...(mark && { marks: mark }) }] : [];

function inline(line: string): AdfNode[] {
	const nodes: AdfNode[] = [];
	let at = 0;
	for (const match of line.matchAll(INLINE)) {
		const [whole, code, label, href, url, strong, em] = match;
		nodes.push(...text(line.slice(at, match.index)));
		at = match.index + whole.length;
		const link = href ?? url;
		if (code) nodes.push(...text(code, [{ type: 'code' }]));
		else if (link) {
			nodes.push(
				...text(label ?? url, [{ type: 'link', attrs: { href: link } }])
			);
		} else if (strong) nodes.push(...text(strong, [{ type: 'strong' }]));
		else nodes.push(...text(em, [{ type: 'em' }]));
	}
	nodes.push(...text(line.slice(at)));
	return nodes;
}

function paragraph(lines: string[]): AdfNode {
	return {
		type: 'paragraph',
		content: lines.flatMap((line, i) => [
			...(i > 0 ? [{ type: 'hardBreak' }] : []),
			...inline(line.trim())
		])
	};
}

/** Whether a line starts something other than more of a paragraph */
const startsBlock = (line: string) =>
	!line.trim() || FENCE.test(line) || HEADING.test(line) || ITEM.test(line);

/** Markdown as an ADF document */
export function markdownToAdf(markdown: string): AdfDoc {
	const lines = markdown.split(/\r?\n/);
	let at = 0;
	let taskIds = 0;

	/** The list starting at `at`: items indented as its first one, deeper ones nested */
	const list = (): AdfNode => {
		const [, indent, , number, first] = ITEM.exec(lines[at]) as RegExpExecArray;
		const checks = CHECKBOX.test(first);
		const items: AdfNode[] = [];
		while (at < lines.length) {
			const match = ITEM.exec(lines[at]);
			if (!match || match[1].length < indent.length) break;
			if (match[1].length > indent.length && !checks) {
				// ITEM matched, so the last item exists: the first one set `indent`
				(items.at(-1)?.content as AdfNode[]).push(list());
				continue;
			}
			const box = CHECKBOX.exec(match[4]);
			// A checklist can't hold plain items, nor a numbered list bullets
			const sameKind =
				Boolean(box) === checks &&
				(checks || Boolean(match[3]) === Boolean(number));
			if (!sameKind) break;
			at++;
			const more: string[] = [];
			while (at < lines.length && /^\s/.test(lines[at])) {
				if (startsBlock(lines[at])) break;
				more.push(lines[at++]);
			}
			const content = paragraph([box ? box[2] : match[4], ...more]);
			items.push(
				box
					? {
							type: 'taskItem',
							attrs: {
								localId: String(++taskIds),
								state: box[1] === ' ' ? 'TODO' : 'DONE'
							},
							content: content.content
						}
					: { type: 'listItem', content: [content] }
			);
		}
		if (checks) {
			return {
				type: 'taskList',
				attrs: { localId: String(++taskIds) },
				content: items
			};
		}
		return number
			? {
					type: 'orderedList',
					attrs: { order: Number(number) },
					content: items
				}
			: { type: 'bulletList', content: items };
	};

	const content: AdfNode[] = [];
	while (at < lines.length) {
		const line = lines[at];
		const fence = FENCE.exec(line);
		const heading = HEADING.exec(line);
		if (!line.trim()) at++;
		else if (fence) {
			const code: string[] = [];
			at++;
			while (at < lines.length && !lines[at].trim().startsWith(fence[1])) {
				code.push(lines[at++]);
			}
			at++;
			content.push({
				type: 'codeBlock',
				...(fence[2] && { attrs: { language: fence[2] } }),
				content: text(code.join('\n'))
			});
		} else if (heading) {
			at++;
			content.push({
				type: 'heading',
				attrs: { level: heading[1].length },
				content: inline(heading[2])
			});
		} else if (ITEM.test(line)) content.push(list());
		else {
			const own = [line];
			at++;
			while (at < lines.length && !startsBlock(lines[at])) {
				own.push(lines[at++]);
			}
			content.push(paragraph(own));
		}
	}
	return { type: 'doc', version: 1, content };
}

function markdownText(node: AdfNode): string {
	const value = node.text ?? '';
	const marks = new Map((node.marks ?? []).map((m) => [m.type, m]));
	let out = value;
	if (marks.has('code')) out = `\`${out}\``;
	if (marks.has('em')) out = `*${out}*`;
	if (marks.has('strong')) out = `**${out}**`;
	const href = marks.get('link')?.attrs?.href;
	if (typeof href === 'string' && href !== value) out = `[${out}](${href})`;
	return out;
}

const indent = (value: string) => value.replace(/\n(?!\n|$)/g, '\n  ');

/** An ADF node as Markdown; a node this doesn't know gives its text */
export function adfToMarkdown(node: AdfNode | null | undefined): string {
	if (!node) return '';
	const children = (Array.isArray(node.content) ? node.content : []).map(
		adfToMarkdown
	);
	const joined = children.join('');
	const attr = (name: string) => String(node.attrs?.[name] ?? '');
	switch (node.type) {
		case 'text':
			return markdownText(node);
		case 'hardBreak':
			return '\n';
		case 'heading':
			return `${'#'.repeat(Number(node.attrs?.level) || 1)} ${joined}`;
		case 'codeBlock':
			return `\`\`\`${attr('language')}\n${joined}\n\`\`\``;
		case 'bulletList':
			return children.map((c) => `- ${indent(c)}`).join('\n');
		case 'orderedList':
			return children
				.map((c, i) => `${(Number(node.attrs?.order) || 1) + i}. ${indent(c)}`)
				.join('\n');
		case 'taskList':
			return children.join('\n');
		case 'taskItem':
			return `- [${node.attrs?.state === 'DONE' ? 'x' : ' '}] ${indent(joined)}`;
		case 'listItem':
			return children.join('\n');
		case 'tableRow':
			return children.join(' | ');
		case 'table':
			return children.join('\n');
		case 'rule':
			return '---';
		case 'mention':
		case 'emoji':
		case 'status':
			return attr('text') || attr('shortName');
		case 'inlineCard':
		case 'blockCard':
		case 'embedCard':
			return attr('url');
		case 'doc':
		case 'blockquote':
		case 'panel':
		case 'expand':
			return children.filter(Boolean).join('\n\n');
		default:
			return joined;
	}
}
