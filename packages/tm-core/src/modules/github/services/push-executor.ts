/**
 * @fileoverview Runs a push plan against GitHub.
 *
 * Writes are sequential with a short pause. The link for a new issue is saved
 * to the task right after the issue is created, so a crash never loses it (and
 * if even that save fails, the hidden marker lets the next run find the issue).
 */

import type { TaskStatus } from '../../../common/types/index.js';
import type { TasksDomain } from '../../tasks/tasks-domain.js';
import { assigneeOf } from '../../tasks/utils/assignee.js';
import type { GitHubClient } from '../adapters/github-client.interface.js';
import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';
import { stripTerminalControls } from '../../../common/utils/terminal-text.js';
import type {
	GitHubLink,
	PlanStep,
	ProjectCounts,
	PushPlan,
	RemoteIssue,
	RenderedIssue,
	SyncTask
} from '../types.js';
import {
	DEFAULT_LABEL_PREFIX,
	hashIssue,
	isTaskgraphLabel,
	labelSpec,
	renderIssue
} from './issue-renderer.js';
import {
	blockedByWarning,
	linkedIssueNumbers,
	planBlockedBy
} from './blocked-by.js';
import { statusFromIssue, statusToPush } from './issue-status.js';
import { type BoardPlan, syncProjectBoard } from './project-board.js';
import { getLink } from './sync-planner.js';

/** The slice of TasksDomain the executor needs */
type TaskWriter = Pick<TasksDomain, 'modifyTask'>;

export interface ExecutorDeps {
	client: GitHubClient;
	tasks: TaskWriter;
	/** Issues as listed for the plan; an update keeps their other labels */
	remote: RemoteIssue[];
	/** Left out, each issue keeps the choice of its last push */
	includeDetails?: boolean;
	/** Milestone title per tag (`github.milestones`); set on new issues only */
	milestones?: ReadonlyMap<string, string>;
	/** Issue type name per tag (`github.issueTypes`); set on new issues only */
	issueTypes?: ReadonlyMap<string, string>;
	/** `github.labelPrefix`; defaults to `taskgraph` */
	labelPrefix?: string;
	/** Sync GitHub's "blocked by" relationships; off when the plan couldn't read them */
	syncBlockedBy?: boolean;
	/**
	 * The board changes the plan read (#1191, #1218); null when a board is
	 * configured but couldn't be read, left out when none is
	 */
	board?: BoardPlan | null;
	delayMs?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => Date;
}

export interface ExecutionCounts {
	created: number;
	updated: number;
	skipped: number;
	closed: number;
	blockedByAdded: number;
	blockedByRemoved: number;
	/** Set when a project board is configured */
	project?: ProjectCounts;
	/** Things the push could not do, such as a missing milestone or issue dependencies */
	warnings: string[];
}

const defaultSleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What GitHub holds right after an issue is created: open, no state reason */
const asCreated = (issue: RenderedIssue): RenderedIssue => ({
	...issue,
	state: 'open',
	stateReason: undefined
});

export async function executePush(
	plan: PushPlan,
	tasks: SyncTask[],
	deps: ExecutorDeps
): Promise<ExecutionCounts> {
	const { client } = deps;
	const repo = plan.repo;
	const sleep = deps.sleep ?? defaultSleep;
	const now = deps.now ?? (() => new Date());
	const delayMs = deps.delayMs ?? 400;
	const prefix = deps.labelPrefix ?? DEFAULT_LABEL_PREFIX;
	const counts: ExecutionCounts = {
		created: 0,
		updated: 0,
		skipped: 0,
		closed: 0,
		blockedByAdded: 0,
		blockedByRemoved: 0,
		warnings: []
	};

	const byKey = new Map(
		tasks.map((t) => [`${t.tag}\u0000${t.task.id}`, t] as const)
	);
	const find = (step: PlanStep) => byKey.get(`${step.tag}\u0000${step.taskId}`);

	// Issue numbers known so far, per tag
	const numbers = new Map<string, Map<string, number>>();
	const setNumber = (tag: string, id: string, n: number) => {
		if (!numbers.has(tag)) numbers.set(tag, new Map());
		numbers.get(tag)?.set(id, n);
	};
	for (const { tag, task } of tasks) {
		const link = getLink(task, repo);
		if (link) setNumber(tag, String(task.id), link.issueNumber);
	}

	const detailsFor = (task: SyncTask['task']) =>
		deps.includeDetails ?? getLink(task, repo)?.includeDetails;
	const remoteOf = new Map(deps.remote.map((i) => [i.number, i]));
	// The status written, and the base saved after (#1227, #1228)
	const statusOf = ({ task }: SyncTask, step: PlanStep) => {
		const link = getLink(task, repo);
		return statusToPush(
			task,
			link,
			link && remoteOf.get(link.issueNumber),
			step.pullRequest,
			prefix
		);
	};
	const render = ({ tag, task }: SyncTask, step: PlanStep) =>
		renderIssue(
			{ ...task, status: statusOf({ tag, task }, step).status },
			{
				tag,
				labelPrefix: prefix,
				includeDetails: detailsFor(task),
				issueNumbers: numbers.get(tag)
			}
		);

	// The issue's labels as GitHub holds them; push owns only the taskgraph ones
	const labelsOn = new Map(deps.remote.map((i) => [i.number, i.labels]));
	const withOthers = (own: string[], current: string[]) => [
		...own,
		...current.filter((l) => !isTaskgraphLabel(l, prefix))
	];

	/**
	 * `status` and `assignee` are what GitHub now holds, as far as the push
	 * knows: a pull compares against them, so a push cut short between passes
	 * must not claim a state GitHub never got
	 */
	const saveLink = async (
		{ tag, task }: SyncTask,
		issueNumber: number,
		url: string,
		bodyHash: string,
		status: TaskStatus,
		assignee: string | undefined
	) => {
		const link: GitHubLink = {
			repo,
			issueNumber,
			url,
			syncedAt: now().toISOString(),
			lastPushedStatus: status,
			bodyHash,
			...(assignee && { assignee }),
			...(detailsFor(task) && { includeDetails: true })
		};
		// Read metadata under the lock: a claim made during the push stays,
		// and so does the board's base, which pass 4 moves (#1228)
		const saved = await deps.tasks.modifyTask(
			task.id,
			(current) => {
				const board = getLink(current as SyncTask['task'], repo)?.board;
				const github = board ? { ...link, board } : link;
				return { metadata: { ...current.metadata, github } };
			},
			tag
		);
		task.metadata = saved.metadata;
	};

	let wrote = false;
	const pace = async () => {
		if (wrote && delayMs > 0) await sleep(delayMs);
		wrote = true;
	};

	/**
	 * Move the issue from the last synced assignee to the task's, leaving
	 * anyone else assigned on GitHub alone. The add goes first: GitHub
	 * ignores a login it can't assign without an error, and the old
	 * assignee stays until the new one has taken
	 * @returns The new base: the task's assignee if GitHub kept it
	 */
	const reassignIssue = async (
		number: number,
		base: string | undefined,
		assignee: string | undefined,
		{ taskId }: { taskId: string }
	): Promise<string | undefined> => {
		let issue: RemoteIssue | undefined;
		if (assignee) {
			await pace();
			issue = await withAssigneeHint(
				() => client.changeAssignees(number, 'add', [assignee]),
				{ assignee, repo, taskId }
			);
			// With no base there is no one to keep; GitHub drops every assignee
			// without push access, and the task keeps its own as on create
			if (base && !heldBy(issue, assignee)) {
				throw errorWithHint(
					ERROR_CODES.API_ERROR,
					`GitHub did not assign ${stripTerminalControls(assignee)} to issue #${number}`,
					assigneeHint(assignee, repo, taskId)
				);
			}
		}
		if (base && base !== assignee) {
			await pace();
			issue = await client.changeAssignees(number, 'remove', [base]);
		}
		return issue ? heldBy(issue, assignee) : undefined;
	};

	const pending = plan.steps.filter(
		(s) => s.action === 'create' || s.action === 'update'
	);
	for (const step of plan.steps) {
		if (step.action === 'skip') counts.skipped++;
	}

	// Recovered links are saved straight away; their body is refreshed below
	for (const step of pending.filter((s) => s.recovered)) {
		const target = find(step);
		if (!target || step.issueNumber === undefined) continue;
		setNumber(step.tag, step.taskId, step.issueNumber);
		// GitHub's assignee is unknown here: no base, so pass 2 writes the task's
		await saveLink(
			target,
			step.issueNumber,
			step.url ?? '',
			'',
			step.remoteStatus ?? target.task.status,
			undefined
		);
	}

	const labels = new Set<string>([prefix]);
	for (const step of pending) {
		const target = find(step);
		if (target) for (const l of render(target, step).labels) labels.add(l);
	}
	if (pending.length > 0) {
		await client.ensureLabels([...labels].map((l) => labelSpec(l, prefix)));
	}

	const creates = pending.filter((s) => s.action === 'create');
	// A deferred or cancelled task's new issue stays out of the milestone (#1214)
	const inMilestone = (step: PlanStep) =>
		!['deferred', 'cancelled'].includes(find(step)?.task.status ?? '');
	const milestoneOf = await resolveMilestones(
		client,
		repo,
		new Set(creates.filter(inMilestone).map((s) => s.tag)),
		deps.milestones,
		counts.warnings
	);
	const typeOf = await resolveIssueTypes(
		client,
		repo,
		new Set(creates.map((s) => s.tag)),
		deps.issueTypes,
		counts.warnings
	);

	// Pass 1: create missing issues so every task has a number
	for (const step of creates) {
		const target = find(step);
		if (!target) continue;
		const rendered = render(target, step);
		const assignee = assigneeOf(target.task);
		const milestone = inMilestone(step) ? milestoneOf.get(step.tag) : undefined;
		const type = typeOf.get(step.tag);
		await pace();
		const issue = await withAssigneeHint(
			() =>
				client.createIssue({
					title: rendered.title,
					body: rendered.body,
					labels: rendered.labels,
					...(assignee && { assignees: [assignee] }),
					...(milestone !== undefined && { milestone }),
					...(type && { type })
				}),
			{ assignee, repo, taskId: step.taskId }
		);
		setNumber(step.tag, step.taskId, issue.number);
		labelsOn.set(issue.number, issue.labels);
		await saveLink(
			target,
			issue.number,
			issue.url,
			hashIssue(asCreated(rendered)),
			statusFromIssue(issue, undefined, prefix),
			heldBy(issue, assignee)
		);
		counts.created++;
	}

	// Pass 2: now that all numbers exist, bring bodies and state up to date
	for (const step of pending) {
		const target = find(step);
		if (!target) continue;
		const link = getLink(target.task, repo);
		if (!link) continue;
		const rendered = render(target, step);
		const { base: status } = statusOf(target, step);
		const hash = hashIssue(rendered);
		const assignee = assigneeOf(target.task);
		const reassign = assignee !== link.assignee;
		// An unchanged issue still records a details choice made now (links saved before #1181)
		const remember =
			Boolean(detailsFor(target.task)) !== Boolean(link.includeDetails);
		if (hash === link.bodyHash && !reassign && !remember) continue;
		let base = link.assignee;
		if (hash !== link.bodyHash) {
			const current = labelsOn.get(link.issueNumber);
			await pace();
			const issue = await client.updateIssue(link.issueNumber, {
				title: rendered.title,
				body: rendered.body,
				...(current && { labels: withOthers(rendered.labels, current) }),
				state: rendered.state,
				stateReason: rendered.stateReason
			});
			// Not listed (its taskgraph label was removed): the update returned its labels
			if (!current) {
				await pace();
				await client.updateIssue(link.issueNumber, {
					labels: withOthers(rendered.labels, issue.labels)
				});
			}
		}
		if (reassign) {
			base = await reassignIssue(link.issueNumber, link.assignee, assignee, {
				taskId: step.taskId
			});
		}
		await saveLink(target, link.issueNumber, link.url, hash, status, base);
		if (step.action === 'update') counts.updated++;
	}

	// Pass 3: "blocked by" relationships, now that every issue exists. An
	// extra, so a failure is one warning and the push goes on (#1186)
	if (deps.syncBlockedBy) {
		try {
			const relations = await client.getBlockedBy(
				linkedIssueNumbers(tasks, repo)
			);
			const idOf = (n: number) => relations.get(n)?.id as string;
			for (const step of planBlockedBy(repo, plan.steps, tasks, relations)) {
				for (const change of ['add', 'remove'] as const) {
					for (const n of step[change]) {
						await pace();
						await client.changeBlockedBy(
							change,
							idOf(step.issueNumber),
							idOf(n)
						);
						counts[change === 'add' ? 'blockedByAdded' : 'blockedByRemoved']++;
					}
				}
			}
		} catch (error) {
			counts.warnings.push(blockedByWarning(error));
		}
	}

	// Pass 4: the project board, now that every issue exists (#1191)
	if (deps.board) {
		const { warnings, ...board } = await syncProjectBoard(
			client,
			deps.board,
			repo,
			pace,
			({ task, tag, record }) =>
				deps.tasks
					.modifyTask(
						task.id,
						(current) => {
							const link = getLink(current as SyncTask['task'], repo);
							if (!link) return {};
							const github: GitHubLink = { ...link, board: record };
							return { metadata: { ...current.metadata, github } };
						},
						tag
					)
					.then(() => undefined)
		);
		counts.project = { ...board, synced: warnings.length === 0 };
		counts.warnings.push(...warnings);
	} else if (deps.board === null) {
		// The plan's warning says why (#1217)
		counts.project = { added: 0, updated: 0, synced: false };
	}

	for (const step of plan.steps.filter((s) => s.action === 'close')) {
		if (step.issueNumber === undefined) continue;
		await pace();
		await client.updateIssue(step.issueNumber, {
			state: 'closed',
			stateReason: 'not_planned'
		});
		counts.closed++;
	}

	return counts;
}

/**
 * The milestone number for each tag that gets new issues and has a
 * milestone configured, reading the repo's milestones once. A title the
 * repo doesn't have adds a warning; its issues are created without one
 */
async function resolveMilestones(
	client: GitHubClient,
	repo: string,
	tags: Set<string>,
	titles: ReadonlyMap<string, string> | undefined,
	warnings: string[]
): Promise<Map<string, number>> {
	const numbers = new Map<string, number>();
	const wanted = [...(titles ?? [])].filter(([tag]) => tags.has(tag));
	if (wanted.length === 0) return numbers;
	const byTitle = new Map(
		(await client.listMilestones()).map((m) => [m.title, m.number])
	);
	for (const [tag, title] of wanted) {
		const number = byTitle.get(title);
		if (number !== undefined) numbers.set(tag, number);
		else
			warnings.push(
				`Milestone "${title}" (github.milestones for tag ${tag}) is not in ${repo}; new issues for that tag have no milestone`
			);
	}
	return numbers;
}

/**
 * The issue type name for each tag that gets new issues and has one
 * configured, in the repo's spelling, reading the repo's types once. A name
 * the repo doesn't offer, or types it can't read, adds a warning; those
 * issues are created without a type
 */
async function resolveIssueTypes(
	client: GitHubClient,
	repo: string,
	tags: Set<string>,
	names: ReadonlyMap<string, string> | undefined,
	warnings: string[]
): Promise<Map<string, string>> {
	const types = new Map<string, string>();
	const wanted = [...(names ?? [])].filter(([tag]) => tags.has(tag));
	if (wanted.length === 0) return types;
	let offered: string[];
	try {
		offered = await client.listIssueTypes();
	} catch (error) {
		warnings.push(
			`Could not read the issue types of ${repo} (${error instanceof Error ? error.message : String(error)}); new issues have no type`
		);
		return types;
	}
	const byName = new Map(offered.map((t) => [t.toLowerCase(), t]));
	for (const [tag, name] of wanted) {
		const type = byName.get(name.toLowerCase());
		if (type) types.set(tag, type);
		else
			warnings.push(
				`Issue type "${name}" (github.issueTypes for tag ${tag}) is not offered by ${repo}; new issues for that tag have no type`
			);
	}
	return types;
}

/**
 * The base after a write that sent `assignee`: it, if GitHub kept it.
 * Without push access GitHub drops assignees silently, and a base naming
 * someone else would have the next push remove them
 */
function heldBy(
	issue: RemoteIssue,
	assignee: string | undefined
): string | undefined {
	return assignee && issue.assignees.includes(assignee) ? assignee : undefined;
}

/**
 * Run a GitHub write that sets `assignee`; GitHub refuses (422) a login that
 * can't be assigned in the repo, so say how to fix that
 */
async function withAssigneeHint<T>(
	write: () => Promise<T>,
	{
		assignee,
		repo,
		taskId
	}: { assignee: string | undefined; repo: string; taskId: string }
): Promise<T> {
	try {
		return await write();
	} catch (error) {
		if (
			!assignee ||
			!(error instanceof Error) ||
			!/\(422\)/.test(error.message)
		) {
			throw error;
		}
		throw Object.assign(error, {
			hint: assigneeHint(assignee, repo, taskId)
		});
	}
}

function assigneeHint(assignee: string, repo: string, taskId: string) {
	return `Only collaborators on ${repo} can be assigned. Add ${stripTerminalControls(assignee)} as a collaborator, or change it with \`taskgraph update ${taskId} --assignee <login>\``;
}
