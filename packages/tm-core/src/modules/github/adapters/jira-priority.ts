/**
 * @fileoverview Task priorities as Jira's, matched by name
 */

import { TASK_PRIORITIES } from '../../../common/constants/index.js';
import type { TaskPriority } from '../../../common/types/index.js';
import { type JiraApi, refusedFields, statusOfFailure } from './jira-api.js';

/**
 * The issue property for a priority push couldn't send: `{ left }` holds the
 * priority Jira had then. Push sends it once it can, unless someone has
 * chosen another in Jira
 */
export const PRIORITY = 'taskgraph-priority';

interface JiraPriority {
	id: string;
	name: string;
}

/** What Jira's own schemes call each priority, likeliest first */
const NAMES: Record<TaskPriority, string[]> = {
	critical: ['Critical', 'Highest', 'Blocker'],
	high: ['High', 'Major'],
	medium: ['Medium', 'Normal'],
	low: ['Low', 'Minor']
};

/**
 * The Jira priority for a task's, by the name config gives it or a usual
 * one; undefined when the project has neither
 */
function pickPriority(
	priority: TaskPriority,
	offered: JiraPriority[],
	names: ReadonlyMap<TaskPriority, string>
): JiraPriority | undefined {
	const named = names.get(priority);
	return (named === undefined ? NAMES[priority] : [named])
		.map((name) =>
			offered.find((p) => p.name.toLowerCase() === name.toLowerCase())
		)
		.find(Boolean);
}

/** The parts of an issue that say whether its priority still has to be sent */
interface Issue {
	id: string;
	fields: { priority?: { id: string } | null };
	properties?: Record<string, unknown>;
}

const waitingAt = ({ fields }: Issue) => ({
	left: fields.priority?.id ?? null
});

export class JiraPriorities {
	private offered?: Promise<JiraPriority[]>;

	constructor(
		private readonly api: JiraApi,
		private readonly project: () => Promise<{ id: string; key: string }>,
		private readonly names: ReadonlyMap<TaskPriority, string>,
		private readonly notes: Set<string>
	) {}

	/** Push couldn't send this issue's priority, and no one chose one since */
	isWaiting(issue: Issue): boolean {
		const record = issue.properties?.[PRIORITY] as
			| { left?: unknown }
			| undefined;
		return record?.left !== undefined && record.left === waitingAt(issue).left;
	}

	async has(wanted: string): Promise<boolean> {
		return (await this.find(wanted)).id !== undefined;
	}

	/** Record on a new issue that its priority couldn't be sent */
	async keepWaiting(wanted: string, issue: Issue): Promise<void> {
		if (await this.has(wanted)) return;
		await this.api
			.request(
				'PUT',
				`issue/${issue.id}/properties/${PRIORITY}`,
				waitingAt(issue)
			)
			// Without the record the priority is left alone: the issue exists,
			// and a failure must not lose its link
			.catch(() => {});
	}

	/**
	 * Send a write with the task's priority, or without it when the project
	 * has none by that name or its screen lacks the field
	 * @param issue The issue as it is, for an update
	 */
	async send<T>(
		wanted: string | undefined,
		write: (
			field: { priority?: { id: string } },
			record: Array<{ key: string; value: object }>
		) => Promise<T>,
		issue?: Issue
	): Promise<T> {
		if (!wanted) return write({}, []);
		const { id, lacks } = await this.find(wanted);
		if (lacks) this.notes.add(lacks);
		if (!id) {
			return write(
				{},
				issue ? [{ key: PRIORITY, value: waitingAt(issue) }] : []
			);
		}
		const sent = issue ? [{ key: PRIORITY, value: { sent: true } }] : [];
		try {
			return await write({ priority: { id } }, sent);
		} catch (error) {
			// Refused whole, so nothing was written
			if (!refusedFields(error).includes('priority')) throw error;
			const { key } = await this.project();
			this.notes.add(
				`Priority is not set in ${key}: its issue screen doesn't have the field`
			);
			return write({}, sent);
		}
	}

	/** The project's priority for a task's, or why there is none */
	private async find(wanted: string): Promise<{ id?: string; lacks?: string }> {
		if (!TASK_PRIORITIES.includes(wanted as TaskPriority)) return {};
		const { id, key } = await this.project();
		this.offered ??= this.api
			.request('GET', `priority/search?projectId=${id}`)
			.then((page) => page.values);
		try {
			const offered = await this.offered;
			const picked = pickPriority(wanted as TaskPriority, offered, this.names);
			if (picked) return { id: picked.id };
			const has = offered.map((p) => p.name).join(', ') || 'no priorities';
			return {
				lacks: `Priority ${wanted} is not set in ${key}, which has ${has}. Name one in jira.priorities in .taskgraph/config.json`
			};
		} catch (error) {
			const status = statusOfFailure(error);
			if (status !== 400 && status !== 403 && status !== 404) throw error;
			return {
				lacks: `Priority is not set in ${key}: ${(error as Error).message}`
			};
		}
	}
}
