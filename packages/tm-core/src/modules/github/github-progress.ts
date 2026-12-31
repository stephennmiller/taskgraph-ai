/**
 * @fileoverview `github.progress: "github"` (experimental, #1228): status
 * and assignee live on GitHub. A change is saved to the local cache as
 * pending (the outbox, see progress-cache.ts), then written straight to its
 * issue and board card, and taken out of the outbox. When GitHub can't be
 * reached, or inside a loop run, it stays queued until the loop ends or the
 * next `github push`. In mode 'file' nothing here does anything.
 */

import path from 'node:path';
import {
	LOOP_CHILD_ENV,
	PARALLEL_WORKER_ENV
} from '../../common/constants/auto-update.js';
import { TASKGRAPH_PROGRESS_FILE } from '../../common/constants/paths.js';
import {
	ERROR_CODES,
	errorWithHint,
	TaskGraphError
} from '../../common/errors/taskgraph-error.js';
import type { Task } from '../../common/types/index.js';
import { FileOperations } from '../storage/adapters/file-storage/file-operations.js';
import {
	type ProgressMode,
	ProgressStore,
	type SentProgress
} from '../storage/adapters/file-storage/progress-cache.js';
import { type TaskClaim, withoutClaim } from '../tasks/utils/claim.js';
import type { GitHubDomain } from './github-domain.js';
import type { GitHubDomainOptions } from './github-domain-options.js';
import {
	type ProgressSwitchResult,
	switchProgress
} from './progress-switch.js';
import { linkedIssueNumbers } from './services/blocked-by.js';
import {
	DEFAULT_LABEL_PREFIX,
	parseMarker
} from './services/issue-renderer.js';
import { sameStatus, statusFromIssue } from './services/issue-status.js';
import { sentOf, writeProgress } from './services/progress-writer.js';
import { getLink } from './services/sync-planner.js';
import type {
	GitHubLink,
	IssueRef,
	PullPlan,
	PushPlan,
	RemoteIssue,
	SyncTask
} from './types.js';

/** GitHub's author_association for people with access to the repo */
const TRUSTED_AUTHORS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

type Host = Pick<
	GitHubDomain,
	| 'trackerName'
	| 'resolveRepo'
	| 'client'
	| 'loadTasks'
	| 'requireTasks'
	| 'currentLogin'
	| 'requireLogin'
	| 'pull'
>;

/** What a status change did on GitHub; empty in mode 'file' */
export interface ProgressSyncResult {
	/** Whether the change reached GitHub, or waits in the outbox */
	githubSync?: 'written' | 'queued';
	/** Why it is queued, when a GitHub call failed */
	reason?: string;
}

/** Tries before `next --claim` gives up on tasks others took on GitHub */
const CLAIM_ATTEMPTS = 3;

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/** Each task and subtask of the tasks, by its key in progress.json */
function itemsByKey(tasks: SyncTask[]): Map<string, Task> {
	const items = new Map<string, Task>();
	for (const { task } of tasks) {
		items.set(String(task.id), task);
		for (const sub of task.subtasks ?? []) {
			items.set(`${task.id}.${sub.id}`, sub as unknown as Task);
		}
	}
	return items;
}

export class GitHubProgress {
	private readonly store: ProgressStore;

	constructor(
		private readonly host: Host,
		private readonly projectRoot: string,
		private readonly options: GitHubDomainOptions,
		private readonly env: NodeJS.ProcessEnv = process.env
	) {
		this.store = new ProgressStore(
			new FileOperations(),
			path.join(projectRoot, TASKGRAPH_PROGRESS_FILE),
			options.getProgressMode?.() ?? 'file'
		);
	}

	private repoName?: Promise<string>;

	/** The repo, asked once: each ask runs `gh` (a failed ask is asked again) */
	private repo(): Promise<string> {
		this.repoName ??= this.host.resolveRepo().catch((error) => {
			this.repoName = undefined;
			throw error;
		});
		return this.repoName;
	}

	private get enabled(): boolean {
		return this.store.mode === 'github' && !this.unsupported;
	}

	/**
	 * Mode 'github' in a project now on another tracker, such as one that
	 * moved to GitLab: status, assignee and links are only in this clone's
	 * cache, so nothing may look synced until the mode is off
	 */
	private get unsupported(): TaskGraphError | undefined {
		if (this.store.mode !== 'github') return undefined;
		let tracker: string;
		try {
			tracker = this.host.trackerName;
		} catch (error) {
			// config.json names no tracker: the change is saved, so say why it waits
			if (error instanceof TaskGraphError) return error;
			throw error;
		}
		if (tracker === 'GitHub') return undefined;
		return errorWithHint(
			ERROR_CODES.INVALID_CONFIGURATION,
			`github.progress is "github", which doesn't work with ${tracker}: task status stays in this clone`,
			'Run `taskgraph issues progress off` to keep it in tasks.json, then try again'
		);
	}

	/** Throws when the mode can't work with this tracker; push and import ask first */
	assertSupported(): void {
		if (this.unsupported) throw this.unsupported;
	}

	/** A loop run's sessions leave their changes queued for the loop's end */
	private get inLoop(): boolean {
		return (
			this.env[LOOP_CHILD_ENV] === '1' || this.env[PARALLEL_WORKER_ENV] === '1'
		);
	}

	private tagOf(tag?: string): string {
		return tag || this.options.getActiveTag?.() || 'master';
	}

	/**
	 * After `set-status`: write the changed tasks' progress to GitHub. Never
	 * throws; a failure leaves it queued, with the reason. Inside a loop run
	 * it stays queued until the loop ends
	 */
	async afterChange(
		tag: string | undefined,
		ids: string[]
	): Promise<ProgressSyncResult> {
		if (this.unsupported) {
			return { githubSync: 'queued', reason: this.unsupported.message };
		}
		if (!this.enabled) return {};
		if (this.inLoop) return { githubSync: 'queued' };
		try {
			const left = await this.write(this.tagOf(tag), ids);
			return { githubSync: left.length > 0 ? 'queued' : 'written' };
		} catch (error) {
			return { githubSync: 'queued', reason: messageOf(error) };
		}
	}

	/**
	 * Send the outbox: every pending entry in the tag, or in every tag.
	 * Throws on a failed GitHub call; what was sent before it is settled
	 */
	async flush(tag?: string): Promise<void> {
		if (!this.enabled) return;
		const pending = await this.store.pendingKeys();
		if (pending.size === 0) return;
		// progress.json isn't in git: a tag renamed or deleted elsewhere is left in it
		const { tags } = await this.host.requireTasks().getTagsWithStats();
		const names = new Set(tags.map((t) => t.name));
		for (const name of pending.keys()) {
			if ((tag === undefined || name === tag) && names.has(name)) {
				await this.write(name);
			}
		}
	}

	/** `github progress on|off`: see progress-switch.ts */
	async switchTo(
		to: ProgressMode,
		options: { repo?: string } = {}
	): Promise<ProgressSwitchResult> {
		const tracker = this.host.trackerName;
		if (to === 'github' && tracker !== 'GitHub') {
			throw new TaskGraphError(
				`Keeping progress on ${tracker} is not supported yet; it works with GitHub only`,
				ERROR_CODES.VALIDATION_ERROR
			);
		}
		return switchProgress(this.host, this.projectRoot, this.store.mode, to, {
			...options,
			queued: () => this.queued()
		});
	}

	/**
	 * `github push --flush-only`: flush the tag's outbox (the active tag's,
	 * or every tag's with allTags). Throws on a failed write
	 * @returns How many were sent and how many still wait for a push
	 */
	async flushCounted(
		options: { tag?: string; allTags?: boolean } = {}
	): Promise<{ sent: number; queued: number }> {
		this.assertSupported();
		const tag = options.allTags ? undefined : this.tagOf(options.tag);
		const before = await this.queued(tag);
		await this.flush(tag);
		const queued = await this.queued(tag);
		return { sent: before - queued, queued };
	}

	/** For `github status`: the mode, and how many changes are queued */
	async summary(): Promise<{ progress: ProgressMode; queued: number }> {
		return { progress: this.store.mode, queued: await this.queued() };
	}

	/** How many entries the outbox holds, in the tag or in every tag */
	async queued(tag?: string): Promise<number> {
		let count = 0;
		for (const [name, keys] of await this.store.pendingKeys()) {
			if (tag === undefined || name === tag) count += keys.length;
		}
		return count;
	}

	/**
	 * Write the pending entries among `ids` (each task's subtasks and parent
	 * included), or every pending entry in the tag
	 * @returns The keys still pending: tasks with no issue yet wait for push
	 */
	private async write(tag: string, ids?: string[]): Promise<string[]> {
		const pending = (await this.store.pendingKeys()).get(tag) ?? [];
		const wanted = ids && new Set(ids.flatMap((id) => [id, id.split('.')[0]]));
		const keys = pending.filter((key) => !wanted || wanted.has(key));
		if (keys.length === 0) return [];
		const tasks = await this.host.loadTasks(tag);
		const items = itemsByKey(tasks);
		const sent = new Map<string, SentProgress>();
		try {
			// Subtasks have no issue: their progress stays in this clone
			for (const key of keys.filter((k) => k.includes('.'))) {
				const item = items.get(key);
				if (item) sent.set(key, sentOf(item));
			}
			const top = keys.filter((k) => !k.includes('.') && items.has(k));
			if (top.length === 0) return keys.filter((k) => !sent.has(k));
			const repo = await this.repo();
			const targets = top
				.map((k) => items.get(k) as Task)
				.filter((task) => getLink(task, repo));
			if (targets.length > 0) {
				await writeProgress({
					client: this.host.client(repo),
					repo,
					tag,
					tasks,
					targets,
					labelPrefix: this.options.getLabelPrefix?.() ?? DEFAULT_LABEL_PREFIX,
					project: this.options.getProject?.(),
					writer: this.host.requireTasks(),
					syncedAt: (this.options.now?.() ?? new Date()).toISOString(),
					sent
				});
			}
		} finally {
			await this.store.settle(tag, sent);
		}
		return keys.filter((k) => !sent.has(k));
	}

	/**
	 * `next --claim`: claim the next task, assigned to the signed-in user.
	 * In mode 'github' the claim is written to its issue and card and the
	 * issue read back; when someone else holds it there, this clone takes
	 * GitHub's state and claims the next task, up to CLAIM_ATTEMPTS times.
	 * Two clones that assign themselves at once: the login that sorts first
	 * keeps it (no lock label)
	 */
	async claimNext(
		options: { tag?: string } = {}
	): Promise<{ claim: TaskClaim | null } & ProgressSyncResult> {
		const login = (await this.host.currentLogin()) ?? undefined;
		const tasks = this.host.requireTasks();
		const except = new Set<string>();
		// Someone else's task, and its subtasks: no claim of theirs is shared here
		if (this.enabled && login) {
			for (const { task } of await this.host.loadTasks(
				this.tagOf(options.tag)
			)) {
				if (task.assignee && task.assignee !== login) {
					except.add(String(task.id));
				}
			}
		}
		for (let attempt = 1; ; attempt++) {
			const claim = await tasks.claimNext({
				tag: options.tag,
				assignee: login,
				...(except.size > 0 && { except })
			});
			if (claim && this.unsupported) {
				return {
					claim,
					githubSync: 'queued',
					reason: this.unsupported.message
				};
			}
			if (!claim || !this.enabled || !login) return { claim };
			if (this.inLoop) return { claim, githubSync: 'queued' };
			const id = String(claim.task.id);
			const tag = this.tagOf(options.tag);
			let lost = false;
			try {
				lost = await this.heldElsewhere(tag, id, login, false);
				if (!lost) {
					const result = await this.afterChange(tag, [id]);
					if (result.githubSync !== 'written') return { claim, ...result };
					lost = await this.heldElsewhere(tag, id, login, true);
				}
			} catch (error) {
				return { claim, githubSync: 'queued', reason: messageOf(error) };
			}
			if (!lost) return { claim, githubSync: 'written' };
			// This clone let it go: nothing is claimed
			if (attempt === CLAIM_ATTEMPTS) return { claim: null };
			except.add(id);
		}
	}

	/**
	 * Whether another login holds task `id`'s issue. When one does, this
	 * clone backs off: it leaves the issue (if `assigned` itself) and takes
	 * GitHub's status and assignee, synced, without its claim
	 */
	private async heldElsewhere(
		tag: string,
		id: string,
		login: string,
		assigned: boolean
	): Promise<boolean> {
		if (id.includes('.')) return false;
		const repo = await this.repo();
		const task = itemsByKey(await this.host.loadTasks(tag)).get(id);
		const link = task && getLink(task, repo);
		if (!link || link.imported) return false;
		const client = this.host.client(repo);
		const issue = await client.getIssue(link.issueNumber);
		const others = issue.assignees.filter((a) => a !== login);
		const mine = assigned && issue.assignees.includes(login);
		const status = statusFromIssue(
			issue,
			link.lastPushedStatus,
			this.options.getLabelPrefix?.()
		);
		// Started or closed on GitHub since this clone's last sync: a claim
		// would reopen or restart it
		const moved =
			!assigned &&
			status !== 'pending' &&
			!sameStatus(status, link.lastPushedStatus);
		if (
			!moved &&
			(others.length === 0 || (mine && others.every((a) => a > login)))
		) {
			return false;
		}
		if (mine) await client.changeAssignees(link.issueNumber, 'remove', [login]);
		const assignee = others[0];
		const saved = await this.host.requireTasks().modifyTask(
			id,
			(current) => {
				const github: GitHubLink = {
					...(getLink(current as Task, repo) ?? link),
					lastPushedStatus: status,
					assignee
				};
				return {
					status,
					assignee,
					metadata: { ...withoutClaim(current.metadata), github }
				};
			},
			tag
		);
		await this.store.settle(tag, new Map([[id, sentOf(saved as Task)]]));
		return true;
	}

	/**
	 * A task this clone has no link for (a fresh clone, or a teammate's
	 * after `github progress on` took links out of tasks.json) finds its
	 * issue by the marker in the body and takes the issue's status and
	 * assignee, so push doesn't open a second issue. Only issues opened by
	 * the repo's owner, members or collaborators count: anyone can get the
	 * label through an issue form, and an author can add the hidden marker
	 * to their body after a maintainer labels it. The issue's title must be
	 * the task's, as push writes it. A task with a queued
	 * change keeps it, for push to send
	 * @param dryRun Relink in memory only
	 * @returns The tasks, read again when one was relinked
	 */
	async relink(
		repo: string,
		tag: string | undefined,
		tasks: SyncTask[],
		remote: RemoteIssue[],
		linkedElsewhere: ReadonlySet<IssueRef>,
		dryRun = false
	): Promise<SyncTask[]> {
		if (!this.enabled) return tasks;
		const linked = new Set([
			...linkedElsewhere,
			...linkedIssueNumbers(tasks, repo)
		]);
		const byMarker = new Map<string, RemoteIssue>();
		for (const issue of remote) {
			const marker = parseMarker(issue.body);
			if (
				marker &&
				!linked.has(issue.number) &&
				TRUSTED_AUTHORS.has(issue.authorAssociation ?? '')
			) {
				byMarker.set(`${marker.tag}\u0000${marker.id}`, issue);
			}
		}
		const pending = await this.store.pendingKeys();
		const syncedAt = (this.options.now?.() ?? new Date()).toISOString();
		let relinked = false;
		const out: SyncTask[] = [];
		for (const synced of tasks) {
			const { tag, task } = synced;
			const issue = byMarker.get(`${tag}\u0000${task.id}`);
			// Another branch's task with the same ID keeps its own issue
			const sameTask =
				issue?.title.trim() === `[${task.id}] ${task.title}`.trim();
			if (!issue || !sameTask || task.metadata?.github) {
				out.push(synced);
				continue;
			}
			const status = statusFromIssue(
				issue,
				undefined,
				this.options.getLabelPrefix?.()
			);
			const assignee = issue.assignees[0];
			const github: GitHubLink = {
				repo,
				issueNumber: issue.number,
				url: issue.url,
				syncedAt,
				lastPushedStatus: status,
				bodyHash: '',
				...(assignee && { assignee })
			};
			const queued = pending.get(tag)?.includes(String(task.id));
			const change = (current: Pick<Task, 'metadata'>) => ({
				...(!queued && { status, assignee }),
				metadata: { ...current.metadata, github }
			});
			if (dryRun) {
				out.push({ tag, task: { ...task, ...change(task) } });
				continue;
			}
			const saved = await this.host
				.requireTasks()
				.modifyTask(task.id, change, tag);
			if (!queued) {
				await this.store.settle(
					tag,
					new Map([[String(task.id), sentOf(saved as Task)]])
				);
			}
			relinked = true;
		}
		if (dryRun) return out;
		return relinked ? this.host.loadTasks(tag) : tasks;
	}

	/** After a push: its created and updated tasks are on GitHub now */
	async settlePushed(plan: PushPlan, tasks: SyncTask[]): Promise<void> {
		const written = new Set(
			plan.steps
				.filter((s) => s.action === 'create' || s.action === 'update')
				.map((s) => `${s.tag}\u0000${s.taskId}`)
		);
		for (const tag of new Set(tasks.map((t) => t.tag))) {
			const sent = new Map<string, SentProgress>();
			for (const { task } of tasks.filter((t) => t.tag === tag)) {
				if (written.has(`${tag}\u0000${task.id}`)) {
					sent.set(String(task.id), sentOf(task));
				}
			}
			await this.store.settle(tag, sent);
		}
	}

	/**
	 * A pull never overwrites a change still in the outbox: a status GitHub
	 * changed too is a conflict, and the assignee stays
	 */
	async guardPull(plan: PullPlan): Promise<PullPlan> {
		const pending = await this.store.pendingKeys();
		if (pending.size === 0) return plan;
		const steps = plan.steps.map((step) => {
			if (!pending.get(step.tag)?.includes(step.taskId)) return step;
			const { assignTo, ...rest } = step;
			const kept = assignTo === undefined ? {} : { githubAssignee: assignTo };
			return step.action === 'apply'
				? {
						...rest,
						...kept,
						action: 'conflict' as const,
						reason:
							'changed here and not on GitHub yet, the local status is kept'
					}
				: { ...rest, ...kept };
		});
		return { ...plan, steps };
	}

	/** After a pull: what it took from GitHub is not news for GitHub */
	async settlePulled(plan: PullPlan, tasks: SyncTask[]): Promise<void> {
		const byKey = new Map(tasks.map((t) => [`${t.tag}\u0000${t.task.id}`, t]));
		for (const tag of new Set(plan.steps.map((s) => s.tag))) {
			const sent = new Map<string, SentProgress>();
			for (const step of plan.steps.filter((s) => s.tag === tag)) {
				const task = byKey.get(`${tag}\u0000${step.taskId}`)?.task;
				if (!task || (step.action !== 'apply' && step.assignTo === undefined)) {
					continue;
				}
				sent.set(step.taskId, {
					status: step.action === 'apply' ? step.to : task.status,
					assignee:
						step.assignTo === undefined
							? task.assignee
							: (step.assignTo ?? undefined)
				});
			}
			await this.store.settle(tag, sent);
		}
	}
}
