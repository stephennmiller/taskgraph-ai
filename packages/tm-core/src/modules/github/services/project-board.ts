/**
 * @fileoverview Keeps a GitHub Projects (v2) board in step with the tasks
 * (#1191): push adds each linked issue to the board and sets its Status and
 * Priority. An extra, like "blocked by": any problem is a warning and the
 * REST push stands.
 */

import { createDependencyState } from '../../dependencies/dependency-check.js';
import type {
	BoardField,
	GitHubClient
} from '../adapters/github-client.interface.js';
import type { PlanStep, SyncTask } from '../types.js';
import { getLink } from './sync-planner.js';

/** `github.project` in config.json, with the defaults filled in */
export interface ProjectConfig {
	owner: string;
	number: number;
	fieldNames: Record<BoardField, string>;
	/** Task status, or priority, to option name */
	options: Record<BoardField, Map<string, string>>;
}

const DEFAULT_OPTIONS: Record<BoardField, Record<string, string>> = {
	// A pending task with open dependencies takes the `blocked` option
	status: {
		pending: 'Ready',
		'in-progress': 'In progress',
		review: 'In review',
		done: 'Done',
		deferred: 'Deferred',
		cancelled: 'Cancelled',
		blocked: 'Blocked'
	},
	priority: {
		critical: 'Critical',
		high: 'High',
		medium: 'Medium',
		low: 'Low'
	}
};

const DEFAULT_FIELDS: Record<BoardField, string> = {
	status: 'Status',
	priority: 'Priority'
};

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Read `github.project`; a string says what's wrong with it. Each field is
 * `{ field, options }`, and its options are merged over the defaults
 */
export function projectConfigFrom(raw: unknown): ProjectConfig | string {
	if (
		!isObject(raw) ||
		typeof raw.owner !== 'string' ||
		!raw.owner.trim() ||
		!Number.isSafeInteger(raw.number) ||
		(raw.number as number) < 1
	) {
		return 'github.project needs an "owner" (a user or organization login) and a project "number"';
	}
	const config: ProjectConfig = {
		owner: raw.owner.trim(),
		number: raw.number as number,
		fieldNames: { ...DEFAULT_FIELDS },
		options: { status: new Map(), priority: new Map() }
	};
	for (const kind of ['status', 'priority'] as const) {
		const custom = isObject(raw[kind]) ? raw[kind] : {};
		if (typeof custom.field === 'string' && custom.field.trim()) {
			config.fieldNames[kind] = custom.field.trim();
		}
		const options = isObject(custom.options) ? custom.options : {};
		for (const [key, name] of [
			...Object.entries(DEFAULT_OPTIONS[kind]),
			...Object.entries(options)
		]) {
			if (typeof name === 'string' && name.trim()) {
				config.options[kind].set(key, name.trim());
			}
		}
	}
	return config;
}

/**
 * The option name each field should hold for a task: its status (`blocked`
 * for a pending task whose dependencies aren't done) and its priority
 * @param state `createDependencyState` over the task's tag
 */
function boardOptions(
	task: SyncTask['task'],
	state: ReturnType<typeof createDependencyState>,
	config: ProjectConfig
): Partial<Record<BoardField, string>> {
	const waiting = (task.dependencies ?? []).some(
		(dep) => state(String(task.id), String(dep)) === 'open'
	);
	const status = task.status === 'pending' && waiting ? 'blocked' : task.status;
	return {
		status: config.options.status.get(status),
		priority: task.priority && config.options.priority.get(task.priority)
	};
}

export interface BoardCounts {
	/** Issues added to the board */
	added: number;
	/** Status and Priority values changed */
	updated: number;
	warnings: string[];
}

/**
 * Add each planned task's issue to the board and set Status and Priority
 * where they differ. Imported issues are left alone, as push leaves them.
 * Never throws: a problem is a warning
 */
export async function syncProjectBoard(
	client: GitHubClient,
	raw: unknown,
	repo: string,
	steps: PlanStep[],
	tasks: SyncTask[],
	pace: () => Promise<void>
): Promise<BoardCounts> {
	const counts: BoardCounts = { added: 0, updated: 0, warnings: [] };
	const config = projectConfigFrom(raw);
	if (typeof config === 'string') {
		counts.warnings.push(`Project board not synced: ${config}`);
		return counts;
	}
	const project = `project ${config.owner}/${config.number}`;
	try {
		const board = await client.getProject(
			config.owner,
			config.number,
			config.fieldNames
		);
		if (!board) {
			counts.warnings.push(
				`Project board not synced: ${project} was not found, or the GitHub token can't read it (run \`gh auth refresh -s project\`)`
			);
			return counts;
		}
		for (const kind of ['status', 'priority'] as const) {
			if (!board.fields[kind]) {
				counts.warnings.push(
					`${project} has no single-select field "${config.fieldNames[kind]}"; push did not set it`
				);
			}
		}

		const key = (tag: string, id: string) => `${tag}\u0000${id}`;
		const byKey = new Map(tasks.map((t) => [key(t.tag, String(t.task.id)), t]));
		const targets = steps.flatMap((step) => {
			const target = byKey.get(key(step.tag, step.taskId));
			const link = target && getLink(target.task, repo);
			return step.action !== 'close' && link && !link.imported
				? [{ target, number: link.issueNumber }]
				: [];
		});
		const issues = await client.getProjectItems(
			targets.map((t) => t.number),
			board.id,
			config.fieldNames
		);

		const states = new Map(
			[...new Set(tasks.map((t) => t.tag))].map((tag) => [
				tag,
				createDependencyState(
					tasks.filter((t) => t.tag === tag).map((t) => t.task)
				)
			])
		);
		for (const { target, number } of targets) {
			const issue = issues.get(number);
			if (!issue) continue;
			let item = issue.item;
			if (!item) {
				await pace();
				item = { id: await client.addToProject(board.id, issue.id) };
				counts.added++;
			}
			const wanted = boardOptions(
				target.task,
				states.get(target.tag) as ReturnType<typeof createDependencyState>,
				config
			);
			for (const kind of ['status', 'priority'] as const) {
				const field = board.fields[kind];
				const name = wanted[kind];
				if (!field || !name) continue;
				const option = field.options.find(
					(o) => o.name.toLowerCase() === name.toLowerCase()
				);
				if (!option) {
					const warning = `${project} field "${config.fieldNames[kind]}" has no option "${name}"; add it on GitHub or map it in github.project.${kind}.options`;
					if (!counts.warnings.includes(warning)) counts.warnings.push(warning);
					continue;
				}
				if (item[kind] === option.id) continue;
				await pace();
				await client.setProjectField(board.id, item.id, field.id, option.id);
				counts.updated++;
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		counts.warnings.push(`Project board not fully synced: ${message}`);
	}
	return counts;
}
