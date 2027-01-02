/**
 * @fileoverview Session context for coding agents (`taskgraph prime`)
 * What an agent needs at the start of a session, or after its context is
 * compacted: the task in progress and how to tell it's done, the next few
 * ready tasks, and the workflow rules. This is the single source of those
 * rules; the agent guide init writes only points here. The plugin's taskgraph
 * skill repeats them, because the plugin directory refuses instructions
 * pulled in at run time (manifest.test.ts keeps the two equal).
 */

import { isTaskComplete } from '../../../common/constants/index.js';
import type { AcceptanceCriterion, Task } from '../../../common/types/index.js';
import { normalizeAcceptanceCriteria } from './acceptance-criteria.js';
import {
	type ClaimSession,
	heldByOtherSession,
	subtaskHeldByOther
} from './claim-session.js';
import { rankNextTasks } from './next-task.js';
import { hasNoteSince } from './notes.js';
import { withTagMarker } from './task-commits.js';

/** One workflow rule: what to do, and the command that does it */
export interface PrimeRule {
	text: string;
	command: string;
}

/**
 * The rules an agent follows while planning and working tasks. Each command must be
 * one the CLI registers; tests/unit/taskgraph-claude-md-drift.test.ts checks.
 * Free text goes in single quotes: in double quotes the shell runs backticks
 * and $(...) in it.
 */
export const PRIME_RULES: readonly PrimeRule[] = [
	{
		// The help has the --batch file format. The plugin's skill repeats this
		// rule, and may only name flags its oldest supported CLI has
		text: 'Save a plan with several separate parts as tasks before building it',
		command: 'taskgraph add-task --help'
	},
	{
		text: 'Claim a task before you start it',
		command: 'taskgraph set-status --id=<id> --status=in-progress'
	},
	{
		// Saved as written with a timestamp, no AI call; works on 3 and 3.2
		text: 'Log what you did and decided as you go',
		command: "taskgraph note <id> '<what you did or decided>'"
	},
	{
		text: 'File work you find as a new task instead of doing it now',
		command:
			"taskgraph add-task --title='<title>' -d '<what>' --discovered-from=<id>"
	},
	{
		// set-status done refuses while a criterion is unchecked (#283)
		text: 'Run the tests, check off each criterion that holds, then close it',
		command: 'taskgraph set-status --id=<id> --check=<n> --status=done'
	},
	{
		text: 'Commit with the task ID in the message',
		command: "git commit -m '<type>: <change> [task <id>]'"
	}
];

/** PRIME_RULES with the commit marker naming the tag outside master (#1015) */
const rulesForTag = (tag: string): readonly PrimeRule[] =>
	PRIME_RULES.map((rule) => ({
		...rule,
		command: withTagMarker(rule.command, tag)
	}));

/** A task or subtask as prime shows it. Subtask IDs are dotted ("3.2"). */
export interface PrimeTask {
	id: string;
	title: string;
	status: string;
	priority: string;
	/** The parent task's title, for a subtask */
	parentTitle?: string;
}

export interface PrimeInProgressTask extends PrimeTask {
	/**
	 * How to tell the task is done: its acceptance criteria, or its test
	 * strategy when it has none. Empty when the task states neither.
	 */
	doneWhen: string[];
	/** Its acceptance criteria and whether each is checked, numbered from 1 as `--check` takes them */
	criteria: AcceptanceCriterion[];
}

export interface PrimeContext {
	tag: string;
	counts: { total: number; done: number };
	/** In-progress subtasks, then in-progress tasks with none of their own */
	inProgress: PrimeInProgressTask[];
	/**
	 * In-progress ones another live session or parallel run holds, left out of
	 * `inProgress`; unset when there are none
	 */
	heldByOthers?: PrimeTask[];
	/** Up to `readyLimit` pending tasks or subtasks, in `next` order */
	ready: PrimeTask[];
	rules: readonly PrimeRule[];
	/** The active tag isn't in tasks.json (a stale state.json, say) */
	tagMissing?: true;
}

export interface BuildPrimeContextOptions {
	tag: string;
	/** How many ready tasks to include (default 3) */
	readyLimit?: number;
	/** Who is asking; without a session every task shows */
	session?: ClaimSession;
}

/** Acceptance criteria if any, else the test strategy, else nothing */
function doneWhen(item: {
	acceptanceCriteria?: unknown;
	testStrategy?: string;
}): string[] {
	// Criteria are plain strings in older files, { text, checked } since #283
	const criteria = normalizeAcceptanceCriteria(item.acceptanceCriteria).map(
		(c) => c.text
	);
	if (criteria.length > 0) return criteria;
	const strategy = item.testStrategy?.trim();
	return strategy ? [strategy] : [];
}

/**
 * Build the prime context for one tag's tasks. Pure: reads nothing, prints
 * nothing, and keeps titles and criteria whole (the CLI cuts them to fit).
 */
export function buildPrimeContext(
	tasks: Task[],
	options: BuildPrimeContextOptions
): PrimeContext {
	const readyLimit = options.readyLimit ?? 3;

	const inProgressSubtasks: PrimeInProgressTask[] = [];
	const inProgressTasks: PrimeInProgressTask[] = [];
	const held = new Set<string>();
	for (const task of tasks) {
		const subtasks = (task.subtasks ?? []).filter(
			(st) => st.status === 'in-progress'
		);
		if (heldByOtherSession(task.metadata, options.session)) {
			held.add(String(task.id));
		}
		for (const st of subtasks) {
			if (subtaskHeldByOther(task.metadata, st.metadata, options.session)) {
				held.add(`${task.id}.${st.id}`);
			}
			inProgressSubtasks.push({
				id: `${task.id}.${st.id}`,
				title: st.title,
				status: st.status,
				priority: st.priority || task.priority || 'medium',
				parentTitle: task.title,
				doneWhen: doneWhen(st),
				criteria: normalizeAcceptanceCriteria(st.acceptanceCriteria)
			});
		}
		if (task.status === 'in-progress' && subtasks.length === 0) {
			inProgressTasks.push({
				id: String(task.id),
				title: task.title,
				status: task.status,
				priority: task.priority || 'medium',
				doneWhen: doneWhen(task),
				criteria: normalizeAcceptanceCriteria(task.acceptanceCriteria)
			});
		}
	}

	const titles = new Map(tasks.map((t) => [String(t.id), t.title]));
	// A task whose subtask is in progress is being worked, so it isn't ready
	const working = new Set(
		inProgressSubtasks.map((st) => st.id.slice(0, st.id.indexOf('.')))
	);
	const ready = rankNextTasks(tasks)
		.filter(
			(t) =>
				(t.status || 'pending') === 'pending' &&
				!working.has(String(t.id)) &&
				!held.has(String((t as Task & { parentId?: string }).parentId))
		)
		.slice(0, readyLimit)
		.map((t): PrimeTask => {
			const parentId = (t as Task & { parentId?: string }).parentId;
			return {
				id: String(t.id),
				title: t.title,
				status: t.status || 'pending',
				priority: t.priority || 'medium',
				...(parentId ? { parentTitle: titles.get(parentId) } : {})
			};
		});

	const inProgress = [...inProgressSubtasks, ...inProgressTasks];
	const heldByOthers = inProgress
		.filter((t) => held.has(t.id))
		.map(({ doneWhen: _doneWhen, criteria: _criteria, ...task }) => task);
	return {
		tag: options.tag,
		counts: {
			total: tasks.length,
			done: tasks.filter((t) => isTaskComplete(t.status)).length
		},
		inProgress: inProgress.filter((t) => !held.has(t.id)),
		...(heldByOthers.length > 0 && { heldByOthers }),
		ready,
		rules: rulesForTag(options.tag)
	};
}

/** An in-progress task and the numbers and text of its unchecked criteria */
export interface PrimeUnmetCriteria {
	task: PrimeInProgressTask;
	unmet: { number: number; text: string }[];
}

/**
 * The in-progress tasks with an unchecked acceptance criterion. The plugin's
 * Stop hook blocks a stop once per session for each set of them. Only the task's own
 * criteria count: the Definition of Done is gated at `set-status done`.
 */
export function findUnmetCriteria(
	inProgress: PrimeInProgressTask[]
): PrimeUnmetCriteria[] {
	const result: PrimeUnmetCriteria[] = [];
	for (const task of inProgress) {
		const unmet = task.criteria.flatMap((c, i) =>
			c.checked ? [] : [{ number: i + 1, text: c.text }]
		);
		if (unmet.length > 0) result.push({ task, unmet });
	}
	return result;
}

/**
 * The in-progress tasks and subtasks (the ones prime lists) with no note
 * added at or after `since`. The plugin's Stop hook passes the time the
 * Claude Code session started, to remind the agent to log its work before it
 * stops.
 *
 * A note counts for both a subtask and its parent: a note on task 3 covers
 * in-progress subtask 3.2, and a note on 3.1 covers in-progress task 3.
 * What another live session holds is left out.
 */
export function findUnnotedInProgress(
	tasks: Task[],
	since: Date,
	session?: ClaimSession
): PrimeTask[] {
	const unnoted: PrimeTask[] = [];
	for (const task of tasks) {
		const subtasks = task.subtasks ?? [];
		const taskNoted = hasNoteSince(task.details, since);
		const inProgress = subtasks.filter((st) => st.status === 'in-progress');
		for (const st of inProgress) {
			if (taskNoted || hasNoteSince(st.details, since)) continue;
			if (subtaskHeldByOther(task.metadata, st.metadata, session)) continue;
			unnoted.push({
				id: `${task.id}.${st.id}`,
				title: st.title,
				status: st.status,
				priority: st.priority || task.priority || 'medium',
				parentTitle: task.title
			});
		}
		if (task.status !== 'in-progress' || inProgress.length > 0) continue;
		if (heldByOtherSession(task.metadata, session)) continue;
		const noted =
			taskNoted || subtasks.some((st) => hasNoteSince(st.details, since));
		if (!noted) {
			unnoted.push({
				id: String(task.id),
				title: task.title,
				status: task.status,
				priority: task.priority || 'medium'
			});
		}
	}
	return unnoted;
}
