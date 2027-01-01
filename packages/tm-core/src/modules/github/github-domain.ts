/**
 * @fileoverview GitHubDomain - one-way push of tasks to GitHub Issues
 */

import {
	ERROR_CODES,
	errorWithHint,
	TaskGraphError
} from '../../common/errors/taskgraph-error.js';
import { findOnPath } from '../git/merge-driver/merge-driver-files.js';
import type { TasksDomain } from '../tasks/tasks-domain.js';
import { normalizeTaskId } from '../tasks/validation/task-id.js';
import { cliError, cliSignInHint } from './adapters/cli-api.js';
import { detectTracker } from './adapters/gitlab-tracker.js';
import type {
	IssueClient,
	IssueTracker
} from './adapters/issue-tracker.interface.js';
import type { GitHubDomainOptions } from './github-domain-options.js';
import { GitHubProgress } from './github-progress.js';
import {
	blockedByWarning,
	linkedIssueNumbers,
	planBlockedBy
} from './services/blocked-by.js';
import { applyImport } from './services/import-executor.js';
import { planImport } from './services/import-planner.js';
import { findIssueMixup, type IssueMixup } from './services/issue-mixup.js';
import { DEFAULT_LABEL_PREFIX } from './services/issue-renderer.js';
import {
	type BoardPlan,
	planProjectBoard,
	readCards
} from './services/project-board.js';
import { planPull } from './services/pull-planner.js';
import { recordAssignee, recordPull } from './services/pull-recorder.js';
import {
	branchWarning,
	closingPullRequests,
	isNotImplemented,
	viewerOf
} from './services/push-checks.js';
import { executePush } from './services/push-executor.js';
import {
	followMoves,
	followRenames,
	saveRenamed
} from './services/repo-rename.js';
import {
	assertStillNew,
	closableIssues,
	getLink,
	onlyLinksOf,
	planSync,
	wantedTaskIds,
	writtenLately
} from './services/sync-planner.js';
import { tasksOutside } from './services/tasks-outside.js';
import type {
	GitHubLink,
	GitHubStatus,
	ImportOptions,
	ImportResult,
	PullOptions,
	PullPlan,
	PullResult,
	PushOptions,
	PushPlan,
	PushResult,
	SyncTask,
	UnlinkResult
} from './types.js';

/** The options push and pull share for choosing repo, tags and tasks */
type ScopeOptions = Pick<
	PushOptions,
	'repo' | 'tag' | 'allTags' | 'taskIds' | 'dryRun'
>;

type Prepared = Awaited<ReturnType<GitHubDomain['prepare']>>;

export class GitHubDomain {
	private tasksDomain?: TasksDomain;
	private login?: Promise<string | null>;
	/** What planPush read, so push runs that plan without reading GitHub again */
	private readonly prepared = new WeakMap<PushPlan, Prepared>();
	/** Status changes written straight to GitHub, and the outbox */
	readonly progress: GitHubProgress;
	private detected?: IssueTracker;

	constructor(
		private readonly projectRoot: string,
		private readonly options: GitHubDomainOptions = {}
	) {
		this.progress = new GitHubProgress(this, projectRoot, options);
	}

	/** Read on first use, so commands that never sync don't run git */
	private get tracker(): IssueTracker {
		this.detected ??=
			this.options.tracker ??
			detectTracker(this.projectRoot, {
				choice: this.options.getTracker?.(),
				jira: this.options.getJira?.(),
				labelPrefix: this.options.getLabelPrefix
			});
		return this.detected;
	}

	/** GitHub, GitLab or Jira, from config.json or the git remote */
	get trackerName(): IssueTracker['name'] {
		return this.tracker.name;
	}

	/** Wired by TmCore after the tasks domain is initialized */
	setTasksDomain(tasks: TasksDomain): void {
		this.tasksDomain = tasks;
	}

	/** Is `gh` usable, which repo would be used, and how many tasks are linked */
	async status(options: { repo?: string } = {}): Promise<GitHubStatus> {
		const ghAvailable = await this.tracker.cliAvailable();
		const { cli } = this.tracker;
		const cliInstalled = cli !== undefined && findOnPath(cli) !== null;
		let repo: string | null = options.repo ?? null;
		if (!repo && ghAvailable) {
			repo = await this.tracker.detectRepo();
		}
		const repoProblem =
			repo && ghAvailable && !this.tracker.cli
				? await this.repoProblem(repo)
				: undefined;
		const tasks = await this.loadTasks();
		const linkedTasks = tasks.filter((t) => t.task.metadata?.github).length;
		return {
			tracker: this.tracker.name,
			...(cli && { cli, cliInstalled }),
			signInHint: cli
				? cliSignInHint(cli, !cliInstalled, this.tracker.linkHost)
				: this.tracker.signInHint,
			ghAvailable,
			repo,
			...(repoProblem && { repoProblem }),
			linkedTasks,
			unlinkedTasks: tasks.length - linkedTasks,
			...(await this.progress.summary())
		};
	}

	/** Why a project named in config.json, not read from a checkout, won't open */
	private repoProblem(repo: string): Promise<GitHubStatus['repoProblem']> {
		return this.tracker
			.client(repo)
			.getRepo()
			.then(
				() => undefined,
				({ message, hint }: Error & { hint?: string }) => ({
					message,
					...(hint && { fix: hint })
				})
			);
	}

	/**
	 * The signed-in GitHub user's login (lowercase), or null without `gh`.
	 * Asked once per process; watch mode re-lists often
	 */
	currentLogin(): Promise<string | null> {
		// `next --claim` asks too, and claims without a login: a tracker
		// config.json gets wrong stops only what syncs
		this.login ??= Promise.resolve()
			.then(() => this.tracker)
			.then(
				(tracker) => tracker.viewer(),
				() => null
			);
		return this.login;
	}

	/** currentLogin, or a MISSING_CONFIGURATION error with a fix */
	async requireLogin(): Promise<string> {
		const { tracker } = this;
		const login = await this.currentLogin();
		if (login) return login;
		throw errorWithHint(
			ERROR_CODES.MISSING_CONFIGURATION,
			`Can't tell who you are on ${tracker.name}`,
			tracker.signInHint
		);
	}

	/** Work out what a push would do, without writing anything */
	async planPush(options: PushOptions = {}): Promise<PushPlan> {
		// Queued status changes go first, even with nothing else to push (#1228)
		if (!options.dryRun) await this.progress.flush(this.resolveTag(options));
		const prepared = await this.prepare(options);
		this.prepared.set(prepared.plan, prepared);
		return prepared.plan;
	}

	/**
	 * @param planned A plan planPush returned for the same options: push
	 * runs it as shown, reading GitHub (and the board) once per run (#1218)
	 */
	async push(
		options: PushOptions = {},
		planned?: PushPlan
	): Promise<PushResult> {
		if (!options.dryRun && !planned)
			await this.progress.flush(this.resolveTag(options));
		const { plan, client, tasks, remote, labelPrefix, board, renamed } =
			(planned && this.prepared.get(planned)) ?? (await this.prepare(options));
		const counts = { created: 0, updated: 0, skipped: 0, closed: 0 };
		const warnings = plan.warnings ?? [];

		if (options.dryRun) {
			for (const step of plan.steps) {
				const key = (
					{
						create: 'created',
						update: 'updated',
						skip: 'skipped',
						close: 'closed'
					} as const
				)[step.action];
				counts[key]++;
			}
			const blockedBy = plan.blockedBy ?? [];
			return {
				dryRun: true,
				plan,
				...counts,
				blockedByAdded: blockedBy.reduce((n, s) => n + s.add.length, 0),
				blockedByRemoved: blockedBy.reduce((n, s) => n + s.remove.length, 0),
				orphans: plan.orphans,
				warnings
			};
		}

		// A plan is written once
		if (planned) {
			this.prepared.delete(planned);
			// The tasks may have changed while the user read the plan
			assertStillNew(plan, await this.loadTasks(this.resolveTag(options)));
		}
		await this.saveRenamed(plan.repo, renamed);
		const done = await executePush(plan, tasks, {
			client,
			host: this.tracker.linkHost,
			tasks: this.requireTasks(),
			remote,
			labelPrefix,
			includeDetails: options.includeDetails,
			milestones: this.options.getMilestones?.(),
			issueTypes: this.options.getIssueTypes?.(),
			syncBlockedBy: plan.blockedBy !== undefined,
			board,
			delayMs: options.delayMs,
			sleep: this.options.sleep,
			now: this.options.now
		});
		await this.progress.settlePushed(plan, tasks);
		return {
			dryRun: false,
			plan,
			...done,
			orphans: plan.orphans,
			warnings: [...warnings, ...done.warnings]
		};
	}

	/** Work out which task statuses a pull would change, without writing anything */
	async planPull(options: PullOptions = {}): Promise<PullPlan> {
		const { plan } = await this.preparePull(options);
		return plan;
	}

	/**
	 * Bring task statuses in line with their issues. Writes only to local
	 * tasks, never to GitHub. A task that changed on both sides is left alone.
	 */
	async pull(options: PullOptions = {}): Promise<PullResult> {
		const { plan, tasks, renamed } = await this.preparePull(options);
		if (!options.dryRun) await this.saveRenamed(plan.repo, renamed);
		const counts = {
			applied: 0,
			synced: 0,
			conflicts: 0,
			skipped: 0,
			assigned: 0
		};
		const byKey = new Map(
			tasks.map((t) => [`${t.tag}\u0000${t.task.id}`, t] as const)
		);
		for (const step of plan.steps) {
			const target = byKey.get(`${step.tag}\u0000${step.taskId}`);
			if (step.assignTo !== undefined && target) {
				counts.assigned++;
				if (!options.dryRun) {
					await recordAssignee(
						this.requireTasks(),
						plan.repo,
						step.assignTo,
						target
					);
				}
			}
			if (step.action === 'conflict') counts.conflicts++;
			else if (step.action === 'skip') counts.skipped++;
			else {
				if (!options.dryRun && target) {
					const now = this.options.now?.() ?? new Date();
					await recordPull(
						this.requireTasks(),
						plan.repo,
						step,
						target,
						now.toISOString()
					);
				}
				if (step.action === 'apply') counts.applied++;
				else counts.synced++;
			}
		}
		if (!options.dryRun) await this.progress.settlePulled(plan, tasks);
		return { dryRun: Boolean(options.dryRun), plan, ...counts };
	}

	/**
	 * Create a linked task for each open issue no task is linked to yet, or
	 * link the unlinked task titled `<title> (#<n>)`. Reads GitHub, writes
	 * only local tasks. The links are marked imported, so push leaves these
	 * issues alone and pull follows whether they are open or closed.
	 */
	async import(options: ImportOptions = {}): Promise<ImportResult> {
		this.progress.assertSupported();
		const repo = await this.resolveRepo(options.repo);
		const tag = options.tag ?? this.options.getActiveTag?.() ?? 'master';
		const issues = await this.client(repo).listIssues(options.label, 'open');
		const all = await this.loadTasks();
		const renamed = await this.followRenames(repo, all);
		if (!options.dryRun) await this.saveRenamed(repo, renamed);
		followMoves(all, issues);
		const { steps, skipped } = planImport({ repo, tag, issues, tasks: all });
		const result: ImportResult = {
			dryRun: Boolean(options.dryRun),
			repo,
			tag,
			steps,
			created: steps.filter((s) => s.action === 'create').length,
			linked: steps.filter((s) => s.action === 'link').length,
			skipped
		};
		if (options.dryRun || steps.length === 0) return result;

		await applyImport(steps, issues, {
			projectRoot: this.projectRoot,
			tasksDomain: this.requireTasks(),
			repo,
			tag,
			inTag: all.filter((t) => t.tag === tag).map((t) => t.task),
			tracker: this.tracker,
			syncedAt: (this.options.now?.() ?? new Date()).toISOString()
		});
		return result;
	}

	/**
	 * Forget the issue a task is linked to. The issue itself is left alone.
	 * Without a tag the task id must be linked in exactly one tag.
	 */
	async unlink(
		taskId: string,
		options: { tag?: string } = {}
	): Promise<UnlinkResult> {
		const id = normalizeTaskId(taskId);
		const candidates = (await this.storedTasks(options.tag)).filter(
			(t) => String(t.task.id) === id
		);
		if (candidates.length === 0) {
			throw new TaskGraphError(
				`Task ${id} not found${options.tag ? ` in tag ${options.tag}` : ''}`,
				ERROR_CODES.TASK_NOT_FOUND
			);
		}
		const linked = candidates.filter((t) => t.task.metadata?.github);
		if (linked.length === 0) {
			throw new TaskGraphError(
				`Task ${id} is not linked to a ${this.trackerName} issue`,
				ERROR_CODES.VALIDATION_ERROR
			);
		}
		if (linked.length > 1) {
			throw new TaskGraphError(
				`Task ${id} is linked in several tags (${linked.map((t) => t.tag).join(', ')}); pass --tag to choose one`,
				ERROR_CODES.VALIDATION_ERROR
			);
		}
		const { tag, task } = linked[0];
		const link = task.metadata?.github as GitHubLink;
		await this.requireTasks().modifyTask(
			task.id,
			(current) => {
				const { github: _, ...rest } = current.metadata ?? {};
				return { metadata: rest };
			},
			tag
		);
		return {
			tag,
			taskId: id,
			issueNumber: link.issueNumber,
			url: link.url
		};
	}

	/** A typed `#12` or `TASK-12` that is the issue of a task with another ID */
	async issueMixup(words: readonly string[]): Promise<IssueMixup | undefined> {
		return findIssueMixup(words, await this.storedTasks());
	}

	/** Repo, client, the tasks in scope and the issues on GitHub, for push and pull */
	private async scope(options: ScopeOptions) {
		const repo = await this.resolveRepo(options.repo);
		const client = this.client(repo);
		const tag = this.resolveTag(options);
		let tasks = await this.loadTasks(tag);
		const elsewhere = onlyLinksOf(
			this.tracker.linkHost,
			await tasksOutside(this.projectRoot, tag, this)
		);
		// Links in other tags follow a rename too, but only this scope's are saved
		const renamed = (
			await this.followRenames(repo, [...tasks, ...elsewhere])
		).filter((t) => tasks.includes(t));
		const labelPrefix = this.options.getLabelPrefix?.() ?? DEFAULT_LABEL_PREFIX;
		const written = writtenLately(
			[...tasks, ...elsewhere],
			this.options.now?.() ?? new Date()
		);
		const remote = await client.listIssues(labelPrefix, 'all', written);
		followMoves([...tasks, ...elsewhere], remote);
		const linkedElsewhere = new Set(linkedIssueNumbers(elsewhere, repo));
		const wanted = wantedTaskIds(options.taskIds, tasks);
		tasks = await this.progress.relink(
			repo,
			tag,
			tasks,
			remote,
			linkedElsewhere,
			options.dryRun
		);
		return {
			repo,
			client,
			tag,
			tasks,
			linkedElsewhere,
			remote,
			wanted,
			labelPrefix,
			renamed,
			written
		};
	}

	/** followRenames, asking GitHub what each old name is called now (#1213) */
	private followRenames(repo: string, tasks: SyncTask[]) {
		return followRenames(
			tasks,
			repo,
			async (name) => (await this.client(name).getRepo()).fullName
		);
	}

	private saveRenamed(repo: string, renamed: SyncTask[]) {
		return saveRenamed(this.requireTasks(), repo, renamed);
	}

	private async prepare(options: PushOptions) {
		this.progress.assertSupported();
		const scope = await this.scope(options);
		const { repo, client, tag, tasks, remote, wanted, labelPrefix, renamed } =
			scope;
		const viewer = await viewerOf(client);
		const [{ closing, warnings }, branch] = await Promise.all([
			closingPullRequests(client, closableIssues(tasks, repo, remote)),
			branchWarning(this.projectRoot, client, this.trackerName)
		]);
		if (branch) warnings.unshift(branch);
		const full = planSync({
			...scope,
			closing,
			includeDetails: options.includeDetails,
			closeOrphans: options.closeOrphans,
			scopeTags: tag ? [tag] : undefined,
			viewer
		});
		// Plan against every task so unselected ones are not mistaken for
		// orphans, then keep only the selected steps
		const plan = {
			...full,
			steps: full.steps.filter(
				(s) => !wanted || s.action === 'close' || wanted.includes(s.taskId)
			),
			...(warnings.length > 0 && { warnings })
		};
		// Dependencies are extra: if GitHub can't give them, warn once. A
		// tracker that has none (GitLab Free) says nothing: the bodies list them
		try {
			const relations = await client.getBlockedBy(
				linkedIssueNumbers(tasks, repo)
			);
			plan.blockedBy = planBlockedBy(repo, plan.steps, tasks, relations);
		} catch (error) {
			if (!isNotImplemented(error)) {
				plan.warnings = [...warnings, blockedByWarning(error)];
			}
		}
		// The board is read here, so a dry run shows its changes too (#1218)
		const project = this.options.getProject?.();
		let board: BoardPlan | null | undefined;
		if (project !== undefined) {
			const read = await planProjectBoard(
				client,
				project,
				repo,
				plan.steps,
				tasks
			);
			board = read.board ?? null;
			plan.projectBoard = true;
			if (read.board) plan.project = read.board.counts;
			if (read.warnings.length > 0) {
				plan.warnings = [...(plan.warnings ?? []), ...read.warnings];
			}
		}
		return { plan, client, tasks, remote, labelPrefix, board, renamed };
	}

	private async preparePull(options: PullOptions) {
		const { repo, client, tasks, wanted, labelPrefix, renamed, ...rest } =
			await this.scope(options);
		const selected = wanted
			? tasks.filter((t) => wanted.includes(String(t.task.id)))
			: tasks;
		// Imported issues don't carry the bare label, nor do issues pushed
		// before a prefix change: read every issue
		let remote = rest.remote;
		const labeled = new Set(remote.map((i) => i.number));
		const missing = selected.some((t) => {
			const link = getLink(t.task, repo);
			return link && !labeled.has(link.issueNumber);
		});
		if (missing) {
			remote = await client.listIssues(undefined, 'all', rest.written);
			followMoves(selected, remote);
		}
		const project = this.options.getProject?.();
		const { cards, warnings } =
			project === undefined
				? { cards: undefined, warnings: [] }
				: await readCards(client, project, repo, selected, tasks);
		const plan = await this.progress.guardPull(
			planPull({ repo, tasks: selected, remote, labelPrefix, cards })
		);
		return {
			plan: warnings.length > 0 ? { ...plan, warnings } : plan,
			tasks: selected,
			renamed
		};
	}

	async resolveRepo(repo?: string): Promise<string> {
		const resolved = repo ?? (await this.tracker.detectRepo());
		if (!resolved) {
			// `gh` names the repository, so without it a GitHub checkout has none
			const { cli } = this.tracker;
			if (cli && !(await this.tracker.cliAvailable())) {
				throw cliError(cli, findOnPath(cli) === null, this.tracker.linkHost);
			}
			throw errorWithHint(
				ERROR_CODES.MISSING_CONFIGURATION,
				`No ${this.tracker.name} repository found for this project`,
				`Pass \`--repo owner/name\`, or run this in a ${this.tracker.name} checkout`
			);
		}
		return resolved;
	}

	client(repo: string): IssueClient {
		return this.tracker.client(repo);
	}

	/** The one tag a push covers, or undefined for every tag */
	private resolveTag(options: ScopeOptions): string | undefined {
		if (options.tag && options.allTags) {
			throw new TaskGraphError(
				'Use either tag or allTags, not both',
				ERROR_CODES.VALIDATION_ERROR
			);
		}
		if (options.allTags) return undefined;
		return options.tag ?? this.options.getActiveTag?.();
	}

	requireTasks(): TasksDomain {
		if (!this.tasksDomain) {
			throw new TaskGraphError(
				'GitHubDomain is not wired to the tasks domain',
				ERROR_CODES.INTERNAL_ERROR
			);
		}
		return this.tasksDomain;
	}

	/** The tasks as this tracker sees them: only the links made on its host */
	async loadTasks(tag?: string): Promise<SyncTask[]> {
		return onlyLinksOf(this.tracker.linkHost, await this.storedTasks(tag));
	}

	private async storedTasks(tag?: string): Promise<SyncTask[]> {
		const tasksDomain = this.requireTasks();
		const tags = tag
			? [tag]
			: (await tasksDomain.getTagsWithStats()).tags.map((t) => t.name);
		const result: SyncTask[] = [];
		for (const name of tags) {
			const { tasks } = await tasksDomain.list({
				tag: name,
				includeSubtasks: true
			});
			for (const task of tasks) result.push({ tag: name, task });
		}
		return result;
	}
}
