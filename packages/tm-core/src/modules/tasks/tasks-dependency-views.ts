/**
 * @fileoverview Dependency views of the tasks domain: the dependency tree,
 * bottlenecks and blockers, and the session context for `taskgraph prime`.
 * TasksDomain exposes each one as `tmCore.tasks.<name>`.
 */

import type { Task } from '../../common/types/index.js';
import type { ConfigManager } from '../config/managers/config-manager.js';
import {
	analyzeDependencies,
	type BlockerExplanation,
	buildDependencyTree,
	type DependencyAnalysis,
	type DependencyTree,
	explainBlockers,
	explainNothingReady,
	type NothingReady
} from '../dependencies/index.js';
import type { TaskService } from './services/task-service.js';
import { resolveClaimant } from './utils/claim.js';
import { currentSession, renewClaimsIn } from './utils/claim-session.js';
import { nextTaskSequence, selectNextTask } from './utils/next-task.js';
import { parentDoneGate } from './utils/parent-status.js';
import { buildPrimeContext, type PrimeContext } from './utils/prime-context.js';
import { normalizeTaskId } from './validation/task-id.js';

/** Read-only dependency views behind TasksDomain */
export class TaskDependencyViews {
	constructor(
		private taskService: TaskService,
		private configManager: ConfigManager
	) {}

	/**
	 * Lay tasks out as a dependency tree for display (each task once, under
	 * its deepest dependency). Pass rootId for one task and what depends on it.
	 * Throws NOT_FOUND for a tag the project doesn't have.
	 */
	async getDependencyTree(
		options: { tag?: string; rootId?: string } = {}
	): Promise<DependencyTree> {
		const tasks = await this.taskService.getDependencyView(options.tag);
		return buildDependencyTree(tasks, { rootId: options.rootId });
	}

	/**
	 * Bottlenecks (top 5 unless limit is set), critical path and dependency
	 * cycles for a tag's tasks. With taskId, also explains what blocks that
	 * task (see explainBlockers) from the same task list. Throws NOT_FOUND for
	 * a tag the project doesn't have.
	 */
	async analyzeDependencies(
		options: { tag?: string; limit?: number; taskId?: string } = {}
	): Promise<DependencyAnalysis> {
		const tasks = await this.taskService.getDependencyView(options.tag);
		return analyzeDependencies(tasks, {
			limit: options.limit,
			id: options.taskId
		});
	}

	/**
	 * Explain why a task can't be started: its unfinished dependencies, down
	 * to the root causes (ready work, stalled tasks, missing IDs, cycles).
	 * Works for subtask IDs like "2.1"; a subtask also waits on its parent's
	 * dependencies. Throws if the task or the named tag doesn't exist.
	 */
	async explainBlockers(
		taskId: string,
		options: { tag?: string } = {}
	): Promise<BlockerExplanation> {
		const tasks = await this.taskService.getDependencyView(options.tag);
		return explainBlockers(tasks, normalizeTaskId(taskId));
	}

	/**
	 * Why `next` has nothing to offer in a tag, and the task to act on;
	 * undefined when it has a pick. Skips what someone else's claim holds, as
	 * getNext does
	 */
	async whyNothingReady(
		options: { tag?: string } = {}
	): Promise<NothingReady | undefined> {
		const tasks = await this.taskService.getDependencyView(options.tag);
		return selectNextTask(tasks, { claimant: resolveClaimant() })
			? undefined
			: explainNothingReady(tasks);
	}

	/**
	 * Up to `limit` items in the order `next` would pick them if each were
	 * done as soon as it was picked (see nextTaskSequence), skipping what
	 * someone else's claim holds, as getNext does
	 */
	async getNextSequence(
		limit: number,
		options: { tag?: string } = {}
	): Promise<Task[]> {
		const tasks = await this.taskService.getDependencyView(options.tag);
		return nextTaskSequence(tasks, limit, {
			claimant: resolveClaimant(),
			guardDone: parentDoneGate(this.configManager.getDefinitionOfDone())
		});
	}

	/**
	 * Session context for a coding agent (`taskgraph prime`): the task in
	 * progress with its done-when criteria, the next three ready tasks in
	 * `next` order, and the workflow rules. Uses the active tag by default.
	 * An active tag tasks.json doesn't have gives an empty context with
	 * `tagMissing`, so session start still gets the rules. In a resumed
	 * session it first renews the session's own claims (renewClaimsIn).
	 */
	async getPrimeContext(options: { tag?: string } = {}): Promise<PrimeContext> {
		const activeTag = this.configManager.getActiveTag();
		const tag = options.tag || activeTag;
		if (tag === activeTag && !(await this.taskService.tagExists(tag))) {
			return { ...buildPrimeContext([], { tag }), tagMissing: true };
		}
		const tasks = await this.taskService.getDependencyView(tag);
		const session = currentSession();
		if (renewClaimsIn(tasks, session)) {
			// Best effort: the context still shows when the file can't be written
			await this.taskService
				.modifyTasks(
					(current) => ({
						tasks: renewClaimsIn(current, session),
						result: undefined
					}),
					tag
				)
				.catch(() => undefined);
		}
		return buildPrimeContext(tasks, { tag, session });
	}
}
