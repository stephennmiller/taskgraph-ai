/**
 * @fileoverview Keeps a GitHub Projects (v2) board in step with the tasks
 * (#1191): push adds each linked issue to the board and sets its Status and
 * Priority. An extra, like "blocked by": any problem is a warning and the
 * REST push stands.
 */

import { createDependencyState } from '../../dependencies/dependency-check.js';
import type {
	BoardField,
	GitHubClient,
	ProjectIssue
} from '../adapters/github-client.interface.js';
import type { PlanStep, PushPlan, SyncTask } from '../types.js';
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

/** One issue's changes on the board; `number` is unset for an issue push creates */
interface BoardChange {
	/** Push saves a new issue's link on this task */
	task: SyncTask['task'];
	number?: number;
	issueId?: string;
	/** Set when the issue is on the board already */
	itemId?: string;
	fields: Array<{ fieldId: string; optionId: string }>;
}

/** What push will change on the board, read while planning (#1218) */
export interface BoardPlan {
	boardId: string;
	fieldNames: Record<BoardField, string>;
	changes: BoardChange[];
	/** Issues to add, and Status and Priority values to set */
	counts: NonNullable<PushPlan['project']>;
}

const notSynced = (reason: string) => `Project board not synced: ${reason}`;

/**
 * Read the board and work out what push changes there: each planned task's
 * issue is added if missing, and Status and Priority set where they differ.
 * Imported issues are left alone, as push leaves them. Only reads, so it
 * also runs for a dry run. Never throws: without a board plan, a warning
 * says why
 */
export async function planProjectBoard(
	client: GitHubClient,
	raw: unknown,
	repo: string,
	steps: PlanStep[],
	tasks: SyncTask[]
): Promise<{ board?: BoardPlan; warnings: string[] }> {
	const warnings: string[] = [];
	const config = projectConfigFrom(raw);
	if (typeof config === 'string') {
		return { warnings: [notSynced(config)] };
	}
	const project = `project ${config.owner}/${config.number}`;
	try {
		const board = await client.getProject(
			config.owner,
			config.number,
			config.fieldNames
		);
		if (!board) {
			return {
				warnings: [
					notSynced(
						`${project} was not found, or the GitHub token can't read it (run \`gh auth refresh -s project\`)`
					)
				]
			};
		}
		for (const kind of ['status', 'priority'] as const) {
			if (!board.fields[kind]) {
				warnings.push(
					`${project} has no single-select field "${config.fieldNames[kind]}"; push did not set it`
				);
			}
		}

		const key = (tag: string, id: string) => `${tag}\u0000${id}`;
		const byKey = new Map(tasks.map((t) => [key(t.tag, String(t.task.id)), t]));
		const targets = steps.flatMap(
			(
				step
			): Array<{
				target: SyncTask;
				number?: number;
			}> => {
				const target = byKey.get(key(step.tag, step.taskId));
				if (!target || step.action === 'close') return [];
				if (step.action === 'create') return [{ target }];
				// A recovered link is on the step only
				const link = getLink(target.task, repo);
				const number = link?.issueNumber ?? step.issueNumber;
				return number !== undefined && !link?.imported
					? [{ target, number }]
					: [];
			}
		);
		const issues = await client.getProjectItems(
			targets.flatMap((t) => (t.number === undefined ? [] : [t.number])),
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
		const plan: BoardPlan = {
			boardId: board.id,
			fieldNames: config.fieldNames,
			changes: [],
			counts: { add: 0, status: 0, priority: 0 }
		};
		for (const { target, number } of targets) {
			const issue = number === undefined ? undefined : issues.get(number);
			if (number !== undefined && !issue) continue;
			const item = issue?.item;
			const change: BoardChange = {
				task: target.task,
				number,
				issueId: issue?.id,
				itemId: item?.id,
				fields: []
			};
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
					if (!warnings.includes(warning)) warnings.push(warning);
					continue;
				}
				if (item?.[kind] === option.id) continue;
				change.fields.push({ fieldId: field.id, optionId: option.id });
				plan.counts[kind]++;
			}
			if (!item) plan.counts.add++;
			if (!item || change.fields.length > 0) plan.changes.push(change);
		}
		return { board: plan, warnings };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { warnings: [...warnings, notSynced(message)] };
	}
}

export interface BoardCounts {
	/** Issues added to the board */
	added: number;
	/** Status and Priority values changed */
	updated: number;
	warnings: string[];
}

/**
 * Make the changes `planProjectBoard` found, once push has created the
 * new issues (their links are on the tasks by then). Never throws: a
 * problem is a warning
 */
export async function syncProjectBoard(
	client: GitHubClient,
	board: BoardPlan,
	repo: string,
	pace: () => Promise<void>
): Promise<BoardCounts> {
	const counts: BoardCounts = { added: 0, updated: 0, warnings: [] };
	try {
		// New issues: their numbers, then their node ids, are known only now
		const created = new Map<BoardChange, number>();
		for (const change of board.changes) {
			if (change.number !== undefined) continue;
			const number = getLink(change.task, repo)?.issueNumber;
			if (number !== undefined) created.set(change, number);
		}
		const ids =
			created.size > 0
				? await client.getProjectItems(
						[...created.values()],
						board.boardId,
						board.fieldNames
					)
				: new Map<number, ProjectIssue>();
		for (const change of board.changes) {
			const number = created.get(change);
			const issueId =
				change.issueId ??
				(number === undefined ? undefined : ids.get(number)?.id);
			let itemId = change.itemId;
			if (!itemId) {
				if (!issueId) continue;
				await pace();
				itemId = await client.addToProject(board.boardId, issueId);
				counts.added++;
			}
			for (const { fieldId, optionId } of change.fields) {
				await pace();
				await client.setProjectField(board.boardId, itemId, fieldId, optionId);
				counts.updated++;
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		counts.warnings.push(`Project board not fully synced: ${message}`);
	}
	return counts;
}
