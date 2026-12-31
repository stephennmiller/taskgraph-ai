/**
 * @fileoverview Keeps a GitHub Projects (v2) board in step with the tasks
 * (#1191): push adds each linked issue to the board and sets its Status and
 * Priority. An extra, like "blocked by": any problem is a warning and the
 * REST push stands.
 */

import type { TaskStatus } from '../../../common/types/index.js';
import { createDependencyState } from '../../dependencies/dependency-check.js';
import type {
	BoardField,
	IssueClient,
	ProjectIssue
} from '../adapters/issue-tracker.interface.js';
import type {
	GitHubLink,
	IssueRef,
	PlanStep,
	PushPlan,
	SyncTask
} from '../types.js';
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

/** The option names a link records as the board's base (#1228) */
type BoardRecord = NonNullable<GitHubLink['board']>;

type DependencyState = ReturnType<typeof createDependencyState>;

/**
 * The board's base on a task's link. A link saved before the base existed
 * has none: its Status is then what that push wrote, from the last pushed
 * status. Its Priority isn't known. A task pushed as pending got Ready or
 * Blocked from its dependencies then, which aren't recorded, so a card in
 * either is taken as unmoved (#1236)
 * @param card The card's Status option name now
 */
function boardBase(
	task: SyncTask['task'],
	link: GitHubLink | undefined,
	state: DependencyState,
	config: ProjectConfig,
	card?: string
): BoardRecord {
	if (!link || link.board) return link?.board ?? {};
	if (
		link.lastPushedStatus === 'pending' &&
		(['pending', 'blocked'] as const).some((s) =>
			sameName(config.options.status.get(s), card)
		)
	) {
		return { status: card };
	}
	const status = boardOptions(
		{ ...task, status: link.lastPushedStatus },
		state,
		config
	).status;
	return status ? { status } : {};
}

/** `createDependencyState` over each tag's tasks */
const dependencyStates = (tasks: SyncTask[]) =>
	new Map(
		[...new Set(tasks.map((t) => t.tag))].map((tag) => [
			tag,
			createDependencyState(
				tasks.filter((t) => t.tag === tag).map((t) => t.task)
			)
		])
	);

/** Option names match without regard to case */
export const sameName = (a?: string, b?: string) =>
	a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/** One issue's changes on the board; `number` is unset for an issue push creates */
interface BoardChange {
	/** Push saves a new issue's link on this task */
	task: SyncTask['task'];
	tag: string;
	number?: IssueRef;
	issueId?: string;
	/** Set when the issue is on the board already */
	itemId?: string;
	fields: Array<{ fieldId: string; optionId: string }>;
	/** The base push saves on the link once the fields are set */
	record: BoardRecord;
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
	client: IssueClient,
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
				step: PlanStep;
				number?: IssueRef;
			}> => {
				const target = byKey.get(key(step.tag, step.taskId));
				if (!target || step.action === 'close') return [];
				if (step.action === 'create') return [{ target, step }];
				// A recovered link is on the step only
				const link = getLink(target.task, repo);
				const number = link?.issueNumber ?? step.issueNumber;
				return number !== undefined && !link?.imported
					? [{ target, step, number }]
					: [];
			}
		);
		const issues = await client.getProjectItems(
			targets.flatMap((t) => (t.number === undefined ? [] : [t.number])),
			board.id,
			config.fieldNames
		);

		const states = dependencyStates(tasks);
		const plan: BoardPlan = {
			boardId: board.id,
			fieldNames: config.fieldNames,
			changes: [],
			counts: { add: 0, status: 0, priority: 0 }
		};
		for (const { target, step, number } of targets) {
			const issue = number === undefined ? undefined : issues.get(number);
			if (number !== undefined && !issue) continue;
			const item = issue?.item;
			const state = states.get(target.tag) as DependencyState;
			const base = boardBase(
				target.task,
				getLink(target.task, repo),
				state,
				config,
				board.fields.status?.options.find((o) => o.id === item?.status)?.name
			);
			const change: BoardChange = {
				task: target.task,
				tag: target.tag,
				number,
				issueId: issue?.id,
				itemId: item?.id,
				fields: [],
				record: { ...base }
			};
			// Done, but its issue stays open until the pull request merges (#1227)
			const status = step.pullRequest ? 'review' : target.task.status;
			const wanted = boardOptions({ ...target.task, status }, state, config);
			for (const kind of ['status', 'priority'] as const) {
				const field = board.fields[kind];
				const name = wanted[kind];
				if (!field || !name) continue;
				const option = field.options.find((o) => sameName(o.name, name));
				if (!option) {
					const warning = `${project} field "${config.fieldNames[kind]}" has no option "${name}"; add it on GitHub or map it in github.project.${kind}.options`;
					if (!warnings.includes(warning)) warnings.push(warning);
					continue;
				}
				if (item?.[kind] !== option.id) {
					// Unchanged here since the last sync: the card's value is
					// someone else's change, and stays (#1228). An empty field is
					// nobody's change, as on pull, so it gets set (#1253)
					if (item?.[kind] && sameName(base[kind], name)) continue;
					change.fields.push({ fieldId: field.id, optionId: option.id });
					plan.counts[kind]++;
				}
				change.record[kind] = name;
			}
			if (!item) plan.counts.add++;
			const recorded = (['status', 'priority'] as const).every(
				(kind) => change.record[kind] === base[kind]
			);
			if (!item || change.fields.length > 0 || !recorded) {
				plan.changes.push(change);
			}
		}
		return { board: plan, warnings };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { warnings: [...warnings, notSynced(message)] };
	}
}

/** A card's Status: its option name, and the task status that maps to it */
export interface Card {
	name: string;
	status?: TaskStatus;
	/** The Status option at the last sync, to tell whether the card moved */
	base?: string;
}

/**
 * The Status of each linked task's card, for pull (#1228). Only cards with
 * a base are read, since pull can't tell who moved one without it. Never
 * throws: a problem is a warning
 * @param all Every task in the tags, for dependency state; defaults to `tasks`
 */
export async function readCards(
	client: IssueClient,
	raw: unknown,
	repo: string,
	tasks: SyncTask[],
	all: SyncTask[] = tasks
): Promise<{ cards: Map<IssueRef, Card>; warnings: string[] }> {
	const cards = new Map<IssueRef, Card>();
	const config = projectConfigFrom(raw);
	if (typeof config === 'string') {
		const linked = tasks.some(({ task }) => getLink(task, repo));
		return { cards, warnings: linked ? [notRead(config)] : [] };
	}
	const states = dependencyStates(all);
	const bases = new Map<IssueRef, (card: string) => string | undefined>();
	for (const { tag, task } of tasks) {
		const link = getLink(task, repo);
		if (!link || link.imported) continue;
		const state = states.get(tag) as DependencyState;
		const base = (card?: string) =>
			boardBase(task, link, state, config, card).status;
		if (base()) bases.set(link.issueNumber, base);
	}
	const numbers = [...bases.keys()];
	if (numbers.length === 0) return { cards, warnings: [] };
	try {
		const board = await client.getProject(
			config.owner,
			config.number,
			config.fieldNames
		);
		const options = board?.fields.status?.options;
		if (!board || !options) {
			const what = `project ${config.owner}/${config.number} or its "${config.fieldNames.status}" field`;
			return { cards, warnings: [notRead(`${what} was not found`)] };
		}
		const items = await client.getProjectItems(
			numbers,
			board.id,
			config.fieldNames
		);
		for (const [n, { item }] of items) {
			const name = options.find((o) => o.id === item?.status)?.name;
			if (!name) continue;
			const status = [...config.options.status].find(([, o]) =>
				sameName(o, name)
			)?.[0] as TaskStatus | undefined;
			cards.set(n, { name, status, base: bases.get(n)?.(name) });
		}
		return { cards, warnings: [] };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { cards, warnings: [notRead(message)] };
	}
}

const notRead = (reason: string) =>
	`Project board not read, card moves not pulled: ${reason}`;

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
	client: IssueClient,
	board: BoardPlan,
	repo: string,
	pace: () => Promise<void>,
	/** Saves a card's new base on its task's link (#1228) */
	save: (change: {
		task: SyncTask['task'];
		tag: string;
		record: BoardRecord;
	}) => Promise<void>
): Promise<BoardCounts> {
	const counts: BoardCounts = { added: 0, updated: 0, warnings: [] };
	try {
		// New issues: their numbers, then their node ids, are known only now
		const created = new Map<BoardChange, IssueRef>();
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
				: new Map<IssueRef, ProjectIssue>();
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
			await save(change);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		counts.warnings.push(`Project board not fully synced: ${message}`);
	}
	return counts;
}
