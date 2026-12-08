/**
 * @fileoverview File-based storage implementation for TaskGraph
 */

import path from 'node:path';
import { TASKGRAPH_PROGRESS_FILE } from '../../../../common/constants/paths.js';
import {
	ERROR_CODES,
	TaskGraphError
} from '../../../../common/errors/taskgraph-error.js';
import type {
	ArchiveTasksOptions,
	IStorage,
	LoadTasksOptions,
	MutateTags,
	StorageStats,
	TaskFieldUpdates,
	UpdateStatusOptions,
	UpdateStatusResult,
	WatchEvent,
	WatchOptions,
	WatchSubscription
} from '../../../../common/interfaces/storage.interface.js';
import type {
	Subtask,
	Task,
	TaskMetadata,
	TaskStatus
} from '../../../../common/types/index.js';
import { subtaskInContext } from '../../../tasks/utils/subtask-context.js';
import { ComplexityReportManager } from '../../../reports/managers/complexity-report-manager.js';
import {
	type ArchiveData,
	addToArchive,
	archivedTaskIds,
	highestTaskId,
	insertById,
	selectArchivable,
	takeFromArchive
} from '../../../tasks/utils/archive.js';
import type {
	ClaimNextOptions,
	TaskClaim
} from '../../../tasks/utils/claim.js';
import { claimNextInTasks } from '../../../tasks/utils/claim-next.js';
import {
	parentDoneGate,
	settleChangedParents,
	subtaskShapes
} from '../../../tasks/utils/parent-status.js';
import {
	assertNoNewTaskProblems,
	knownTaskProblems
} from '../../../tasks/validation/stored-tasks.js';
import { FileOperations } from './file-operations.js';
import { FormatHandler } from './format-handler.js';
import { PathResolver } from './path-resolver.js';
import { type ProgressMode, ProgressStore } from './progress-cache.js';
import {
	applyTagUpdate,
	buildTagMetadata,
	checkWritableTag,
	mutateTagsIn
} from './tag-update.js';
import { warnIfUnsupportedSchema } from './schema-version.js';
import { TagOperations } from './tag-operations.js';
import { watchTasksFile } from './watch-tasks-file.js';
import {
	modifyTaskIn,
	setTaskStatusIn,
	setTaskStatusesIn,
	taskNotFound,
	withFreeIds
} from './task-updates.js';

/** What a mutateTasks change returns */
interface MutateOutcome<R> {
	/** The tag's new tasks, or null to leave the file untouched */
	tasks: Task[] | null;
	result: R;
	/** Runs after tasks.json is written, while its lock is still held */
	afterWrite?: () => Promise<void>;
}

/**
 * File-based storage implementation using a single tasks.json file with separated concerns
 */
export class FileStorage implements IStorage {
	private formatHandler: FormatHandler;
	private fileOps: FileOperations;
	private pathResolver: PathResolver;
	private complexityManager: ComplexityReportManager;
	private tagOps: TagOperations;
	private definitionOfDone: () => string[];
	private progress: ProgressStore;

	/**
	 * @param definitionOfDone - The project's Definition of Done, read on each
	 *   write: a parent that finished subtasks would make done must pass it
	 * @param progressMode - `github.progress`; see ProgressStore
	 */
	constructor(
		projectPath: string,
		definitionOfDone: () => string[] = () => [],
		progressMode: ProgressMode = 'file'
	) {
		this.definitionOfDone = definitionOfDone;
		this.formatHandler = new FormatHandler();
		this.fileOps = new FileOperations();
		this.progress = new ProgressStore(
			this.fileOps,
			path.join(projectPath, TASKGRAPH_PROGRESS_FILE),
			progressMode
		);
		this.pathResolver = new PathResolver(projectPath);
		this.complexityManager = new ComplexityReportManager(projectPath);
		this.tagOps = new TagOperations(
			this.pathResolver,
			this.fileOps,
			this.formatHandler,
			this,
			this.progress
		);
	}

	/**
	 * Initialize storage by creating necessary directories
	 */
	async initialize(): Promise<void> {
		await this.fileOps.ensureDir(this.pathResolver.getTasksDir());
	}

	/**
	 * Close storage. File storage holds no open resources.
	 */
	async close(): Promise<void> {}

	/**
	 * Get statistics about the storage
	 */
	async getStats(): Promise<StorageStats> {
		const filePath = this.pathResolver.getTasksPath();

		try {
			const stats = await this.fileOps.getStats(filePath);
			const data = await this.fileOps.readJson(filePath);
			const tags = this.formatHandler.extractTags(data);

			let totalTasks = 0;
			const tagStats = tags.map((tag) => {
				const tasks = this.formatHandler.extractTasks(data, tag);
				const taskCount = tasks.length;
				totalTasks += taskCount;

				return {
					tag,
					taskCount,
					lastModified: stats.mtime.toISOString()
				};
			});

			return {
				totalTasks,
				totalTags: tags.length,
				lastModified: stats.mtime.toISOString(),
				storageSize: 0, // Could calculate actual file sizes if needed
				tagStats
			};
		} catch (error: any) {
			if (error.code === 'ENOENT') {
				return {
					totalTasks: 0,
					totalTags: 0,
					lastModified: new Date().toISOString(),
					storageSize: 0,
					tagStats: []
				};
			}
			throw new Error(`Failed to get storage stats: ${error.message}`);
		}
	}

	/**
	 * Load tasks from the single tasks.json file for a specific tag
	 * Enriches tasks with complexity data from the complexity report
	 */
	async loadTasks(tag?: string, options?: LoadTasksOptions): Promise<Task[]> {
		const filePath = this.pathResolver.getTasksPath();
		const resolvedTag = tag || 'master';

		try {
			const rawData = await this.fileOps.readJson(filePath);
			let tasks = await this.progress.overlay(
				resolvedTag,
				this.formatHandler.extractTasks(rawData, resolvedTag)
			);
			warnIfUnsupportedSchema(
				this.formatHandler.extractMetadata(rawData, resolvedTag),
				resolvedTag,
				filePath
			);

			// Apply filters if provided
			if (options) {
				// Filter by status if specified
				if (options.status) {
					tasks = tasks.filter((task) => task.status === options.status);
				}

				// Exclude subtasks if specified
				if (options.excludeSubtasks) {
					tasks = tasks.map((task) => ({
						...task,
						subtasks: []
					}));
				}
			}

			return await this.enrichTasksWithComplexity(tasks, resolvedTag);
		} catch (error: any) {
			if (error.code === 'ENOENT') {
				return []; // File doesn't exist, return empty array
			}
			// Already says what went wrong (e.g. a corrupt tasks.json)
			if (error instanceof TaskGraphError) {
				throw error;
			}
			throw new Error(`Failed to load tasks: ${error.message}`);
		}
	}

	/**
	 * Load a single task by ID from the tasks.json file
	 * Handles both regular tasks and subtasks (with dotted notation like "1.2")
	 */
	async loadTask(taskId: string, tag?: string): Promise<Task | null> {
		const tasks = await this.loadTasks(tag);

		// Check if this is a subtask (contains a dot)
		if (taskId.includes('.')) {
			const [parentId, subtaskId] = taskId.split('.');
			const parentTask = tasks.find((t) => String(t.id) === parentId);

			if (!parentTask || !parentTask.subtasks) {
				return null;
			}

			const subtask = parentTask.subtasks.find(
				(st) => String(st.id) === subtaskId
			);
			if (!subtask) {
				return null;
			}

			// The view tasks.get gives, with the full dotted ID and resolved deps
			return {
				...subtaskInContext(parentTask, subtask),
				id: taskId,
				subtasks: []
			};
		}

		return tasks.find((task) => String(task.id) === String(taskId)) || null;
	}

	/**
	 * Read-modify-write one tag under the file lock. The tasks are read inside
	 * the lock, so a change made by another writer since the caller started is
	 * never overwritten. Return `tasks: null` to leave the file untouched.
	 * A throw from `mutate` aborts the write. checkWritableTag says which
	 * tags it may write; a missing or empty file starts with this one.
	 * Each parent whose subtasks changed is settled before the save
	 * (settleChangedParents), unless `settle` is false: set-status settles
	 * after each ID itself and may set a parent's status on purpose.
	 * A status, priority or ID problem the change added is refused
	 * (assertNoNewTaskProblems).
	 */
	private async mutateTasks<R>(
		tag: string | undefined,
		mutate: (
			tasks: Task[],
			metadata: TaskMetadata | null
		) => MutateOutcome<R> | Promise<MutateOutcome<R>>,
		{ requireTag = false, settle = true } = {}
	): Promise<R> {
		const filePath = this.pathResolver.getTasksPath();
		const resolvedTag = tag || 'master';
		let result!: R;
		let afterWrite: (() => Promise<void>) | undefined;
		let unchanged = false;

		await this.fileOps.ensureDir(this.pathResolver.getTasksDir());
		await this.fileOps.modifyJson(
			filePath,
			async (fileData: any) => {
				// A missing or empty file starts tagged, as the legacy writers create it
				const existingData =
					fileData && Object.keys(fileData).length > 0
						? fileData
						: { [resolvedTag]: { tasks: [], metadata: {} } };
				checkWritableTag(
					this.formatHandler,
					existingData,
					resolvedTag,
					requireTag,
					filePath
				);
				const stored = this.formatHandler.extractTasks(
					existingData,
					resolvedTag
				);
				const tasks = await this.progress.write(
					resolvedTag,
					stored,
					async (current) => {
						const before = settle ? subtaskShapes(current) : null;
						const known = knownTaskProblems(current);
						const outcome = await mutate(
							current,
							this.formatHandler.extractMetadata(existingData, resolvedTag)
						);
						result = outcome.result;
						afterWrite = outcome.afterWrite;
						if (outcome.tasks === null) return null;
						if (before) {
							settleChangedParents(before, outcome.tasks, this.guardDone());
						}
						assertNoNewTaskProblems(known, outcome.tasks, resolvedTag);
						return outcome.tasks;
					}
				);
				if (tasks === null) {
					unchanged = true;
					return fileData;
				}
				return applyTagUpdate(
					this.formatHandler,
					existingData,
					resolvedTag,
					tasks,
					buildTagMetadata(resolvedTag)
				);
			},
			{
				afterWrite: () => afterWrite?.() ?? Promise.resolve(),
				skipWrite: () => unchanged && this.progress.mode === 'github'
			}
		);

		return result;
	}

	private guardDone() {
		return parentDoneGate(this.definitionOfDone());
	}

	/** See IStorage.mutateTags */
	async mutateTags<R>(mutate: MutateTags<R>): Promise<R> {
		let result!: R;
		await this.fileOps.ensureDir(this.pathResolver.getTasksDir());
		await this.fileOps.modifyJson(
			this.pathResolver.getTasksPath(),
			async (data) => {
				const outcome = await this.progress.writeTags((progress) =>
					mutateTagsIn(
						this.formatHandler,
						data,
						async (tags, metadata) => {
							const had = new Set(tags.keys());
							const change = await mutate(tags, metadata);
							// A tag this write creates (move --to-tag) is checked as a copy is (#1095)
							for (const tag of change.changed) {
								if (!had.has(tag)) {
									this.tagOps.assertNoRetiredIds(tag, tags.get(tag));
								}
							}
							return change;
						},
						this.guardDone(),
						progress
					)
				);
				result = outcome.result;
				return outcome.data;
			}
		);
		return result;
	}

	/** See IStorage.switchProgress */
	async switchProgress(to: ProgressMode): Promise<boolean> {
		let changed: string[] = [];
		await this.fileOps.modifyJson(
			this.pathResolver.getTasksPath(),
			async (data) =>
				(
					await mutateTagsIn(this.formatHandler, data, async (tags) => {
						changed = await this.progress.switchTo(to, tags);
						return { changed, result: undefined };
					})
				).data,
			{ skipWrite: () => changed.length === 0 }
		);
		return changed.length > 0;
	}

	/**
	 * Check if the tasks file exists
	 */
	async exists(_tag?: string): Promise<boolean> {
		const filePath = this.pathResolver.getTasksPath();
		return this.fileOps.exists(filePath);
	}

	/**
	 * Get all available tags from the single tasks.json file
	 */
	async getAllTags(): Promise<string[]> {
		try {
			const filePath = this.pathResolver.getTasksPath();
			const data = await this.fileOps.readJson(filePath);
			return this.formatHandler.extractTags(data);
		} catch (error: any) {
			if (error.code === 'ENOENT') {
				return []; // File doesn't exist
			}
			if (error instanceof TaskGraphError) {
				throw error;
			}
			throw new Error(`Failed to get tags: ${error.message}`);
		}
	}

	/**
	 * Load metadata from the single tasks.json file for a specific tag
	 */
	async loadMetadata(tag?: string): Promise<TaskMetadata | null> {
		const filePath = this.pathResolver.getTasksPath();
		const resolvedTag = tag || 'master';

		try {
			const rawData = await this.fileOps.readJson(filePath);
			return this.formatHandler.extractMetadata(rawData, resolvedTag);
		} catch (error: any) {
			if (error.code === 'ENOENT') {
				return null;
			}
			throw new Error(`Failed to load metadata: ${error.message}`);
		}
	}

	/** Append tasks (see withFreeIds) */
	async appendTasks(tasks: Task[], tag?: string): Promise<Task[]> {
		return this.mutateTasks(
			tag,
			async (existing, metadata) =>
				withFreeIds(
					existing,
					tasks,
					await this.readArchive(),
					tag || 'master',
					highestTaskId({ metadata })
				),
			{ requireTag: true }
		);
	}

	/**
	 * Update task or subtask status by ID - handles file storage logic with parent/subtask relationships
	 */
	async updateTaskStatus(
		taskId: string,
		newStatus: TaskStatus,
		tag?: string,
		options: UpdateStatusOptions = {}
	): Promise<UpdateStatusResult> {
		return this.mutateTasks(
			tag,
			(tasks) => setTaskStatusIn(tasks, taskId, newStatus, options),
			{ settle: false }
		);
	}

	/** See IStorage.updateTaskStatuses */
	async updateTaskStatuses(
		taskIds: string[],
		newStatus: TaskStatus,
		tag?: string,
		options: UpdateStatusOptions = {}
	): Promise<UpdateStatusResult[]> {
		return this.mutateTasks(
			tag,
			(tasks) => setTaskStatusesIn(tasks, taskIds, newStatus, options),
			{ settle: false }
		);
	}

	/** Claim the next unstarted task, from `among` if set, under the file lock */
	async claimNextTask(
		claimant: string,
		tag?: string,
		options: ClaimNextOptions = {}
	): Promise<TaskClaim | null> {
		return this.mutateTasks(tag, async (tasks) => {
			// Read after tasks.json: archive writes archive.json first, so a task
			// is always in one of the two
			const archived = await this.loadArchivedTaskIds(tag);
			const outcome = claimNextInTasks(
				tasks,
				claimant,
				new Date().toISOString(),
				archived,
				options
			);
			return outcome
				? { tasks: outcome.tasks, result: outcome.claim }
				: { tasks: null, result: null };
		});
	}

	/** IDs of the tasks archived in a tag (none without an archive) */
	async loadArchivedTaskIds(tag?: string): Promise<Set<string>> {
		return archivedTaskIds(await this.readArchive(), tag || 'master');
	}

	private async readArchive(): Promise<ArchiveData> {
		try {
			const data = await this.fileOps.readJson(
				this.pathResolver.getArchivePath()
			);
			return data && typeof data === 'object' ? data : {};
		} catch (error: any) {
			if (error.code === 'ENOENT') return {};
			throw error;
		}
	}

	/**
	 * Move finished tasks into archive.json. Locks tasks.json, then
	 * archive.json (restore takes them in the same order), and writes the
	 * archive before tasks.json: if the second write fails the tasks are in
	 * both files, never in neither.
	 */
	async archiveTasks(
		options: ArchiveTasksOptions,
		tag?: string
	): Promise<Task[]> {
		const resolvedTag = tag || 'master';
		if (options.dryRun) {
			return selectArchivable(await this.loadTasks(resolvedTag), options)
				.archive;
		}
		return this.mutateTasks(resolvedTag, async (tasks) => {
			const { archive, keep } = selectArchivable(tasks, options);
			if (archive.length === 0) return { tasks: null, result: [] };
			await this.fileOps.modifyJson(
				this.pathResolver.getArchivePath(),
				(current: ArchiveData) =>
					addToArchive(current ?? {}, resolvedTag, archive, options.now)
			);
			return { tasks: keep, result: archive };
		});
	}

	/**
	 * Move one archived task back into tasks.json. Writes tasks.json before
	 * the archive, for the same reason archiveTasks writes the archive first.
	 */
	async restoreArchivedTask(taskId: string, tag?: string): Promise<Task> {
		const resolvedTag = tag || 'master';
		const id = String(taskId);
		return this.mutateTasks(resolvedTag, async (tasks) => {
			const taken = takeFromArchive(await this.readArchive(), resolvedTag, id);
			if (!taken) {
				throw Object.assign(
					taskNotFound(`Task ${id} isn't archived in tag '${resolvedTag}'`),
					{ hint: 'Archived tasks are in .taskgraph/tasks/archive.json' }
				);
			}
			if (tasks.some((t) => String(t.id) === id)) {
				throw Object.assign(
					new TaskGraphError(
						`Task ${id} is already in tasks.json`,
						ERROR_CODES.VALIDATION_ERROR
					),
					{ hint: `Run \`taskgraph show ${id}\` to see it` }
				);
			}
			return {
				tasks: insertById(tasks, taken.task),
				result: taken.task,
				// Still under the tasks.json lock, so no archive run can interleave
				afterWrite: () =>
					this.fileOps.modifyJson(
						this.pathResolver.getArchivePath(),
						(current: ArchiveData) =>
							takeFromArchive(current ?? {}, resolvedTag, id)?.archive ??
							current
					)
			};
		});
	}

	/**
	 * Change one task or subtask in a single locked read-modify-write
	 */
	async modifyTask(
		taskId: string,
		change: (task: Task | Subtask, isSubtask: boolean) => TaskFieldUpdates,
		tag?: string
	): Promise<Task | Subtask> {
		return this.mutateTasks<Task | Subtask>(tag, (tasks) =>
			modifyTaskIn(tasks, taskId, change)
		);
	}

	/**
	 * Delete a task
	 */
	async deleteTask(taskId: string, tag?: string): Promise<void> {
		await this.mutateTasks(tag, (tasks) => {
			const filteredTasks = tasks.filter(
				(t) => String(t.id) !== String(taskId)
			);

			if (filteredTasks.length === tasks.length) {
				throw taskNotFound(`Task ${taskId} not found`);
			}

			return { tasks: filteredTasks, result: undefined };
		});
	}

	/** See TagOperations */
	async createTag(
		tagName: string,
		options?: { copyFrom?: string; description?: string }
	): Promise<number> {
		return this.tagOps.createTag(tagName, options);
	}

	/** See TagOperations */
	async deleteTag(tag: string): Promise<void> {
		return this.tagOps.deleteTag(tag);
	}

	/** See TagOperations */
	async renameTag(oldTag: string, newTag: string): Promise<void> {
		return this.tagOps.renameTag(oldTag, newTag);
	}

	/** See TagOperations */
	async copyTag(
		sourceTag: string,
		targetTag: string,
		options?: { description?: string }
	): Promise<number> {
		return this.tagOps.copyTag(sourceTag, targetTag, options);
	}

	/** See TagOperations */
	async getTagsWithStats(): ReturnType<TagOperations['getTagsWithStats']> {
		return this.tagOps.getTagsWithStats();
	}

	/** Watch tasks.json for changes (see watchTasksFile) */
	async watch(
		callback: (event: WatchEvent) => void,
		options?: WatchOptions
	): Promise<WatchSubscription> {
		return watchTasksFile(
			this.pathResolver.getTasksPath(),
			this.fileOps,
			callback,
			options
		);
	}

	/**
	 * Enrich tasks with complexity data from the complexity report
	 * Private helper method called by loadTasks()
	 */
	private async enrichTasksWithComplexity(
		tasks: Task[],
		tag: string
	): Promise<Task[]> {
		// Get all task IDs for bulk lookup
		const taskIds = tasks.map((t) => t.id);

		// Load complexity data for all tasks at once (more efficient)
		const complexityMap = await this.complexityManager.getComplexityForTasks(
			taskIds,
			tag
		);

		// If no complexity data found, return tasks as-is
		if (complexityMap.size === 0) {
			return tasks;
		}

		// Enrich each task with its complexity data
		return tasks.map((task) => {
			const complexityData = complexityMap.get(String(task.id));
			if (!complexityData) {
				return task;
			}

			// Merge complexity data into the task
			return {
				...task,
				complexity: complexityData.complexityScore,
				recommendedSubtasks: complexityData.recommendedSubtasks,
				expansionPrompt: complexityData.expansionPrompt,
				complexityReasoning: complexityData.complexityReasoning
			};
		});
	}
}
