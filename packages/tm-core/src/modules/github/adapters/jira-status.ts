/**
 * @fileoverview Task statuses and Jira statuses. Jira has the last word: a
 * task status stands for the Jira status config names, or else for any in
 * its category. Several task statuses share a category (pending, blocked and
 * deferred are all "to do"), so push also writes the status as a label, and
 * the label tells them apart for as long as the issue stays in the category.
 */

import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';
import type { TaskStatus } from '../../../common/types/index.js';

export interface JiraStatus {
	name: string;
	statusCategory?: { key?: string };
}

export interface JiraTransition {
	id: string;
	name: string;
	to: JiraStatus;
	fields?: Record<
		string,
		{
			name?: string;
			required?: boolean;
			hasDefaultValue?: boolean;
			allowedValues?: Array<{ id?: string; name?: string }>;
		}
	>;
}

type StatusNames = ReadonlyMap<TaskStatus, string>;

/** Task statuses per category key; the first is what an unlabelled issue means */
const CATEGORIES = new Map<string, readonly TaskStatus[]>([
	['new', ['pending', 'blocked', 'deferred']],
	['indeterminate', ['in-progress', 'review']],
	['done', ['done', 'cancelled']]
]);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The task status an issue stands for
 * @param labelled The status push last wrote as a label, if any
 */
export function taskStatusOf(
	status: JiraStatus,
	labelled: TaskStatus | undefined,
	names: StatusNames
): TaskStatus {
	const named = [...names]
		.filter(([, name]) => same(name, status.name))
		.map(([task]) => task);
	const inCategory =
		CATEGORIES.get(status.statusCategory?.key ?? 'new') ??
		(CATEGORIES.get('new') as readonly TaskStatus[]);
	// A status config gives its own Jira status isn't meant by another one
	const unnamed = inCategory.filter((s) => !names.has(s));
	const candidates = named.length > 0 ? named : unnamed;
	if (labelled && candidates.includes(labelled)) return labelled;
	return candidates[0] ?? inCategory[0];
}

/**
 * The transition that takes an issue to `wanted`
 * @throws TASK_STATUS_ERROR, with a hint, when the workflow offers none
 */
export function pickTransition(
	key: string,
	from: JiraStatus,
	wanted: TaskStatus,
	transitions: JiraTransition[],
	names: StatusNames
): JiraTransition {
	const name = names.get(wanted);
	const words = name ?? wanted.replace('-', ' ');
	const fits = transitions.filter(({ to }) =>
		name ? same(to.name, name) : taskStatusOf(to, wanted, names) === wanted
	);
	const found = fits.find(({ to }) => same(to.name, words)) ?? fits[0];
	if (found) return found;
	const offered = [...new Set(transitions.map((t) => `"${t.to.name}"`))];
	throw errorWithHint(
		ERROR_CODES.TASK_STATUS_ERROR,
		`${key} can't move from "${from.name}" to ${name ? `"${name}"` : `a status for ${wanted}`}: ${
			offered.length > 0
				? `its workflow only offers ${offered.join(', ')}`
				: 'Jira offers you no status change on it'
		}`,
		offered.length > 0
			? `Move it in Jira first, add that transition to the project's workflow, or set jira.statuses.${wanted} in .taskgraph/config.json to a status it offers`
			: 'Ask a project admin for the "Transition issues" permission'
	);
}

/**
 * Values for the fields a transition requires. Only a resolution can be
 * filled in: the one that sounds like the status, or the first
 * @throws TASK_STATUS_ERROR, with a hint, when another field is required
 */
export function transitionFields(
	key: string,
	transition: JiraTransition,
	wanted: TaskStatus
): Record<string, unknown> | undefined {
	const required = Object.entries(transition.fields ?? {}).filter(
		([, field]) => field.required && !field.hasDefaultValue
	);
	const resolutions = transition.fields?.resolution?.allowedValues ?? [];
	const others = required.filter(
		([id]) => id !== 'resolution' || resolutions.length === 0
	);
	if (others.length > 0) {
		throw errorWithHint(
			ERROR_CODES.TASK_STATUS_ERROR,
			`${key} can't move to "${transition.to.name}": Jira asks for ${others
				.map(([id, field]) => `"${field.name ?? id}"`)
				.join(', ')}`,
			'Move it in Jira and fill that in, or make it optional on the transition'
		);
	}
	if (required.length === 0) return undefined;
	const sounds =
		wanted === 'cancelled' ? /won.?t|cancel|declin|reject/i : /^(done|fixed)$/i;
	const value =
		resolutions.find((r) => sounds.test(r.name ?? '')) ?? resolutions[0];
	return { resolution: { id: value.id } };
}
