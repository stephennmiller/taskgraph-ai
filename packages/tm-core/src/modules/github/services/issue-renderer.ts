/**
 * @fileoverview Pure task -> GitHub issue rendering
 */

import { createHash } from 'node:crypto';
import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';
import type { Task } from '../../../common/types/index.js';
import { normalizeAcceptanceCriteria } from '../../tasks/utils/acceptance-criteria.js';
import type { IssueRef, LabelSpec, RenderedIssue } from '../types.js';

/** The bare label on every pushed issue, and the start of the others (`taskgraph:status/pending`) */
export const DEFAULT_LABEL_PREFIX = 'taskgraph';
/** Only the first line counts: that is where renderIssue writes the marker */
const MARKER_PATTERN = /^<!-- taskgraph:v1 tag=(\S*) id=(\S*) -->(?:\r?\n|$)/;

export interface RenderContext {
	tag: string;
	/** `github.labelPrefix`; defaults to `taskgraph` */
	labelPrefix?: string;
	includeDetails?: boolean;
	/** Issue numbers of already-synced tasks in this tag, by task id */
	issueNumbers?: ReadonlyMap<string, IssueRef>;
}

/** An issue as people write it: `#12`, or its key as it is */
export const issueRef = (issue: IssueRef): string =>
	typeof issue === 'number' ? `#${issue}` : issue;

export function markerFor(tag: string, id: string): string {
	return `<!-- taskgraph:v1 tag=${encodeURIComponent(tag)} id=${encodeURIComponent(id)} -->`;
}

export function parseMarker(body: string): { tag: string; id: string } | null {
	const match = MARKER_PATTERN.exec(body ?? '');
	if (!match) return null;
	try {
		return {
			tag: decodeURIComponent(match[1]),
			id: decodeURIComponent(match[2])
		};
	} catch {
		return null;
	}
}

/**
 * `github.labelPrefix` from config.json, or `taskgraph` when it isn't set
 * @throws TaskGraphError (with a hint) when it isn't a usable label name
 */
export function labelPrefixFrom(github: unknown): string {
	const value =
		github && typeof github === 'object'
			? (github as { labelPrefix?: unknown }).labelPrefix
			: undefined;
	if (value === undefined) return DEFAULT_LABEL_PREFIX;
	// Labels are capped at 50 characters, and a comma splits a label filter
	if (
		typeof value !== 'string' ||
		!value ||
		value.trim() !== value ||
		value.length > 30 ||
		value.includes(',')
	) {
		throw errorWithHint(
			ERROR_CODES.INVALID_CONFIGURATION,
			`github.labelPrefix in .taskgraph/config.json is ${JSON.stringify(value)}; use a label name`,
			"Set it to up to 30 characters with no comma or outer spaces, such as 'tg', or remove it"
		);
	}
	return value;
}

/**
 * The prefixes whose labels push owns and pull reads: the configured one and
 * the default, so issues not yet relabelled after a prefix change still count
 */
export function ownedPrefixes(prefix = DEFAULT_LABEL_PREFIX): string[] {
	return [...new Set([prefix, DEFAULT_LABEL_PREFIX])];
}

/** `<prefix>` and `<prefix>:*` labels belong to push; any other label is left alone */
export function isTaskgraphLabel(
	name: string,
	prefix = DEFAULT_LABEL_PREFIX
): boolean {
	const lower = name.toLowerCase();
	return ownedPrefixes(prefix).some((p) => {
		const own = p.toLowerCase();
		return lower === own || lower.startsWith(`${own}:`);
	});
}

/** Labels are capped at 50 characters by GitHub */
function label(prefix: string, name: string): string {
	return `${prefix}:${name}`.slice(0, 50);
}

const GRAY = 'bfbfbf';
/** Colour and description by what follows `<prefix>:` (#1189) */
const LABEL_STYLES = new Map<string, [color: string, description: string]>([
	['', [GRAY, "Managed by TaskGraph; don't remove"]],
	['priority/critical', ['b60205', 'Critical priority']],
	['priority/high', ['d73a4a', 'High priority']],
	['priority/medium', ['fbca04', 'Medium priority']],
	['priority/low', [GRAY, 'Low priority']],
	['status/pending', ['ededed', 'Pending']],
	['status/in-progress', ['1d76db', 'In progress']],
	['status/review', ['5319e7', 'In review']],
	['status/blocked', ['d73a4a', 'Blocked']],
	['status/deferred', [GRAY, 'Deferred']]
]);

/** How push creates a label it renders: a fixed colour and description per kind */
export function labelSpec(
	name: string,
	prefix = DEFAULT_LABEL_PREFIX
): LabelSpec {
	const kind = name === prefix ? '' : name.slice(prefix.length + 1);
	const [color, description] =
		LABEL_STYLES.get(kind) ??
		(kind.startsWith('tag/')
			? [GRAY, `TaskGraph tag: ${kind.slice('tag/'.length)}`]
			: [GRAY, '']);
	// GitHub caps a description at 100 characters
	return { name, color, description: description.slice(0, 100) };
}

function stateFor(
	status: string
): Pick<RenderedIssue, 'state' | 'stateReason'> {
	if (status === 'done') return { state: 'closed', stateReason: 'completed' };
	if (status === 'cancelled')
		return { state: 'closed', stateReason: 'not_planned' };
	return { state: 'open' };
}

export function renderIssue(task: Task, ctx: RenderContext): RenderedIssue {
	const id = String(task.id);
	const state = stateFor(task.status);
	const prefix = ctx.labelPrefix ?? DEFAULT_LABEL_PREFIX;
	const labels = [prefix];
	if (task.priority) labels.push(label(prefix, `priority/${task.priority}`));
	if (state.state === 'open')
		labels.push(label(prefix, `status/${task.status}`));
	labels.push(label(prefix, `tag/${ctx.tag}`));

	const sections: string[] = [markerFor(ctx.tag, id)];
	if (task.description) sections.push(task.description);

	const blockers = (task.dependencies ?? [])
		.map((dep) => ctx.issueNumbers?.get(String(dep)))
		.filter((n): n is IssueRef => n !== undefined)
		.map((n) => `Blocked by ${issueRef(n)}`);
	if (blockers.length) sections.push(blockers.join('\n'));

	if (task.subtasks?.length) {
		const items = task.subtasks.map((st) => {
			const mark = st.status === 'done' ? 'x' : ' ';
			return `- [${mark}] ${id}.${st.id} ${st.title}`;
		});
		sections.push(`### Subtasks\n${items.join('\n')}`);
	}

	const criteria = normalizeAcceptanceCriteria(task.acceptanceCriteria).map(
		(c) => `- [${c.checked ? 'x' : ' '}] ${c.text}`
	);
	if (criteria.length) {
		sections.push(`### Acceptance criteria\n${criteria.join('\n')}`);
	}

	if (ctx.includeDetails) {
		if (task.details) sections.push(`### Details\n${task.details}`);
		if (task.testStrategy)
			sections.push(`### Test strategy\n${task.testStrategy}`);
	}

	return {
		title: `[${id}] ${task.title}`,
		body: sections.join('\n\n'),
		labels: labels.sort(),
		...state
	};
}

/** Hash of everything written to GitHub, used to skip unchanged issues */
export function hashIssue(issue: RenderedIssue): string {
	const canonical = JSON.stringify([
		issue.title,
		issue.body,
		[...issue.labels].sort(),
		issue.state,
		issue.stateReason ?? null
	]);
	return createHash('sha256').update(canonical).digest('hex');
}
