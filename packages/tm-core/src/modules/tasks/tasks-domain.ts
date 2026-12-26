/**
 * @fileoverview Tasks Domain Facade
 * Public API for task-related operations
 */

import fs from 'node:fs';
import path from 'node:path';
import {
	statusesWhere,
	TASK_PRIORITIES
} from '../../common/constants/index.js';
import { TASKGRAPH_TASKS_FILE } from '../../common/constants/paths.js';
import {
	ERROR_CODES,
	errorWithHint,
	TaskGraphError
} from '../../common/errors/taskgraph-error.js';
import type {
	TaskFieldUpdates,
	WatchEvent,
	WatchOptions,
	WatchSubscription
} from '../../common/interfaces/storage.interface.js';
import type {
	Subtask,
	Task,
	TaskPriority,
	TaskStatus
} from '../../common/types/index.js';
import type { ConfigManager } from '../config/managers/config-manager.js';
import { DependencyService } from './services/dependency.service.js';
import {
	type GenerateTaskFilesOptions,
	type GenerateTaskFilesResult,
	TaskFileGeneratorService
} from './services/task-file-generator.service.js';
import { TaskRemovalService } from './services/task-removal.service.js';
import type {
	GetTaskListOptions,
	TaskListResult
} from './services/task-service.js';
import { TaskService } from './services/task-service.js';
import type {
	UpdateHooks,
	UpdateTaskInput,
	UpdateTaskResult
} from './services/update-task.service.js';
import { TaskAiCommands } from './tasks-ai-commands.js';
import { TaskDependencyViews } from './tasks-dependency-views.js';
import { TaskDetailReads } from './tasks-detail-reads.js';
import { TaskEditCommands } from './tasks-edit-commands.js';
import { TaskStatusCommands } from './tasks-status-commands.js';
import { TaskTagCommands } from './tasks-tag-commands.js';
import { normalizeAssignee } from './utils/assignee.js';
import { currentSession } from './utils/claim-session.js';
import { parseNoteSince } from './utils/notes.js';
import {
	findUnnotedInProgress,
	type PrimeTask
} from './utils/prime-context.js';
import {
	type ReadmeExportOptions,
	writeReadmeExport
} from './utils/readme-export.js';
import { parseStatusFilter } from './utils/task-filters.js';

const PICKABLE_STATUSES = statusesWhere('pickable');

/** The fields updateTask sets as given, with no AI call */
interface FieldEditInput {
	title?: string;
	priority?: string;
	assignee?: string;
	testStrategy?: string;
}

/** `text` trimmed; throws INVALID_INPUT when nothing is left */
function nonEmpty(text: string, field: string, hint: string): string {
	const value = text.trim();
	if (!value) {
		throw errorWithHint(
			ERROR_CODES.INVALID_INPUT,
			`A task's ${field} can't be empty`,
			hint
		);
	}
	return value;
}

/**
 * The fields updateTask sets without the AI, checked as they will be
 * saved, or null when none is given. Throws INVALID_INPUT for an empty
 * title or test strategy, a priority not in TASK_PRIORITIES or a value
 * that isn't a login.
 */
function fieldEdits({
	title,
	priority,
	assignee,
	testStrategy
}: FieldEditInput): TaskFieldUpdates | null {
	const fields: TaskFieldUpdates = {};
	if (title !== undefined) {
		fields.title = nonEmpty(title, 'title', 'Give the new title as text');
	}
	if (testStrategy !== undefined) {
		fields.testStrategy = nonEmpty(
			testStrategy,
			'test strategy',
			'Say how to check the task is done'
		);
	}
	if (priority !== undefined) {
		const value = priority.trim().toLowerCase();
		if (!TASK_PRIORITIES.includes(value as TaskPriority)) {
			throw errorWithHint(
				ERROR_CODES.INVALID_INPUT,
				`"${priority}" isn't a priority`,
				`Use one of: ${TASK_PRIORITIES.join(', ')}`
			);
		}
		fields.priority = value as TaskPriority;
	}
	if (assignee !== undefined) {
		fields.assignee = normalizeAssignee(assignee) ?? undefined;
	}
	return Object.keys(fields).length > 0 ? fields : null;
}

/**
 * Tasks Domain - Unified API for all task operations
 */
export class TasksDomain {
	private taskService: TaskService;
	private tags!: TaskTagCommands;
	private details: TaskDetailReads;
	private dependencyService: DependencyService;
	private removalService: TaskRemovalService;
	private ai: TaskAiCommands;
	private edits: TaskEditCommands;
	private statuses: TaskStatusCommands;
	private views: TaskDependencyViews;
	private taskFileGenerator!: TaskFileGeneratorService;
	private projectRoot: string;
	private configManager: ConfigManager;

	constructor(configManager: ConfigManager) {
		this.projectRoot = configManager.getProjectRoot();
		this.configManager = configManager;
		this.taskService = new TaskService(configManager);
		this.dependencyService = new DependencyService(
			this.taskService,
			this.projectRoot
		);
		this.removalService = new TaskRemovalService(
			this.taskService,
			configManager
		);
		this.ai = new TaskAiCommands(this.taskService, configManager);
		this.edits = new TaskEditCommands(this.taskService, configManager);
		this.statuses = new TaskStatusCommands(this.taskService, configManager);
		this.views = new TaskDependencyViews(this.taskService, configManager);
		this.details = new TaskDetailReads(this.taskService, configManager);
	}

	async initialize(): Promise<void> {
		await this.taskService.initialize();

		// TagService needs storage - get it from TaskService AFTER initialization
		this.tags = new TaskTagCommands(this.taskService, this.projectRoot);

		// TaskFileGeneratorService needs storage and config for active tag
		this.taskFileGenerator = new TaskFileGeneratorService(
			this.taskService.getStorage(),
			this.projectRoot,
			this.configManager
		);
	}

	// ========== Task Retrieval ==========

	/**
	 * Get list of tasks with filtering
	 */
	async list(options?: GetTaskListOptions): Promise<TaskListResult> {
		return this.taskService.getTaskList(options);
	}

	/**
	 * Throw NOT_FOUND, naming the path, when the project has no tasks.json.
	 * list() and getNext() read a missing file as no tasks; call this first
	 * where that would hide a wrong project root.
	 */
	requireTasksFile(): void {
		const tasksPath = path.join(
			this.configManager.getProjectRoot(),
			TASKGRAPH_TASKS_FILE
		);
		if (!fs.existsSync(tasksPath)) {
			throw new TaskGraphError(
				`No tasks file at ${tasksPath}`,
				ERROR_CODES.NOT_FOUND
			);
		}
	}

	/**
	 * Write the tag's task list into the project's README.md, between export
	 * markers (replacing an earlier export)
	 * @throws {TaskGraphError} VALIDATION_ERROR for an unknown status
	 */
	async syncReadme(
		options: ReadmeExportOptions & { tag?: string } = {}
	): Promise<{ readmePath: string }> {
		this.requireTasksFile();
		// A typo would match no task and replace the README's table with an empty one
		parseStatusFilter(options.status);
		const { tasks } = await this.list({ tag: options.tag });
		return {
			readmePath: writeReadmeExport(
				this.configManager.getProjectRoot(),
				tasks,
				{ ...options, projectName: this.configManager.getProjectName() }
			)
		};
	}

	get: TaskDetailReads['get'] = (...a) => this.details.get(...a);

	/**
	 * Get tasks by status
	 */
	async getByStatus(status: TaskStatus, tag?: string): Promise<Task[]> {
		return this.taskService.getTasksByStatus(status, tag);
	}

	/**
	 * Get task statistics
	 */
	async getStats(tag?: string) {
		return this.taskService.getTaskStats(tag);
	}

	/**
	 * Get next available task to work on, skipping what a live claim by
	 * anyone but `claimant` (resolveClaimant() when omitted) holds
	 */
	async getNext(tag?: string, claimant?: string): Promise<Task | null> {
		return this.taskService.getNextTask(tag, claimant);
	}

	claimNext: TaskEditCommands['claimNext'] = (...a) =>
		this.edits.claimNext(...a);
	recordClaimWorker: TaskEditCommands['recordClaimWorker'] = (...a) =>
		this.edits.recordClaimWorker(...a);

	// ===== Dependency views (TaskDependencyViews) =====

	getDependencyTree: TaskDependencyViews['getDependencyTree'] = (...a) =>
		this.views.getDependencyTree(...a);
	analyzeDependencies: TaskDependencyViews['analyzeDependencies'] = (...a) =>
		this.views.analyzeDependencies(...a);
	explainBlockers: TaskDependencyViews['explainBlockers'] = (...a) =>
		this.views.explainBlockers(...a);
	whyNothingReady: TaskDependencyViews['whyNothingReady'] = (...a) =>
		this.views.whyNothingReady(...a);
	getPrimeContext: TaskDependencyViews['getPrimeContext'] = (...a) =>
		this.views.getPrimeContext(...a);
	getNextSequence: TaskDependencyViews['getNextSequence'] = (...a) =>
		this.views.getNextSequence(...a);

	// ===== Dependencies and removal (DependencyService, TaskRemovalService) =====

	addDependency: DependencyService['add'] = (...a) =>
		this.dependencyService.add(...a);
	removeDependency: DependencyService['remove'] = (...a) =>
		this.dependencyService.remove(...a);
	validateDependencies: DependencyService['validate'] = (...a) =>
		this.dependencyService.validate(...a);
	fixDependencies: DependencyService['fix'] = (...a) =>
		this.dependencyService.fix(...a);

	previewTaskRemoval: TaskRemovalService['preview'] = (...a) =>
		this.removalService.preview(...a);
	removeTasks: TaskRemovalService['removeTasks'] = (...a) =>
		this.removalService.removeTasks(...a);
	removeSubtasks: TaskRemovalService['removeSubtasks'] = (...a) =>
		this.removalService.removeSubtasks(...a);
	previewClearSubtasks: TaskRemovalService['previewClear'] = (...a) =>
		this.removalService.previewClear(...a);
	clearSubtasks: TaskRemovalService['clearSubtasks'] = (...a) =>
		this.removalService.clearSubtasks(...a);

	// ===== Archive, notes, restructuring (TaskEditCommands) =====

	archive: TaskEditCommands['archive'] = (...a) => this.edits.archive(...a);
	restore: TaskEditCommands['restore'] = (...a) => this.edits.restore(...a);
	getArchivedIds: TaskEditCommands['getArchivedIds'] = (...a) =>
		this.edits.getArchivedIds(...a);
	addNote: TaskEditCommands['addNote'] = (...a) => this.edits.addNote(...a);
	addSpend: TaskEditCommands['addSpend'] = (...a) => this.edits.addSpend(...a);
	assign: TaskEditCommands['assign'] = (...a) => this.edits.assign(...a);
	addSubtask: TaskEditCommands['addSubtask'] = (...a) =>
		this.edits.addSubtask(...a);
	move: TaskEditCommands['move'] = (...a) => this.edits.move(...a);
	moveTags: TaskEditCommands['moveTags'] = (...a) => this.edits.moveTags(...a);
	moveToTag: TaskEditCommands['moveToTag'] = (...a) =>
		this.edits.moveToTag(...a);

	/**
	 * In-progress tasks and subtasks with no note added at or after `since`
	 * (an ISO time). Throws INVALID_INPUT when `since` isn't a time.
	 */
	async getUnnotedInProgress(options: {
		since: string;
		tag?: string;
	}): Promise<PrimeTask[]> {
		const since = parseNoteSince(options.since);
		const tag = options.tag || this.configManager.getActiveTag();
		const { tasks } = await this.list({ tag });
		return findUnnotedInProgress(tasks, since, currentSession());
	}

	/**
	 * How many tasks and subtasks a loop run can still pick: pending or
	 * in-progress, since a resumed run starts on the in-progress one (#1067).
	 * A subtask with no status counts as pending.
	 */
	async getPickableCount(tag?: string): Promise<number> {
		const { tasks } = await this.list({ tag });
		const pickable = (status?: TaskStatus) =>
			!status || PICKABLE_STATUSES.includes(status);
		let count = 0;
		for (const task of tasks) {
			if (pickable(task.status)) count++;
			count += (task.subtasks ?? []).filter((s) => pickable(s.status)).length;
		}
		return count;
	}

	// ========== Task Status Management ==========

	/**
	 * Add tasks to a tag (the active tag when omitted) as given, without AI.
	 * A task whose ID is taken gets the next free one; the result holds the
	 * IDs as stored.
	 */
	async append(tasks: Task[], tag?: string): Promise<Task[]> {
		return this.taskService
			.getStorage()
			.appendTasks(tasks, tag || this.configManager.getActiveTag());
	}

	/** See IStorage.switchProgress */
	switchProgress(to: 'file' | 'github'): Promise<boolean> {
		return this.taskService.getStorage().switchProgress(to);
	}

	// ===== AI commands (TaskAiCommands, tasks-ai-commands.ts) =====

	analyzeComplexity: TaskAiCommands['analyzeComplexity'] = (...a) =>
		this.ai.analyzeComplexity(...a);
	getComplexityReport: TaskAiCommands['getComplexityReport'] = (...a) =>
		this.ai.getComplexityReport(...a);
	add: TaskAiCommands['add'] = (...a) => this.ai.add(...a);
	expand: TaskAiCommands['expand'] = (...a) => this.ai.expand(...a);
	scope: TaskAiCommands['scope'] = (...a) => this.ai.scope(...a);
	research: TaskAiCommands['research'] = (...a) => this.ai.research(...a);
	updateSubtask: TaskAiCommands['updateSubtask'] = (...a) =>
		this.ai.updateSubtask(...a);
	expandAll: TaskAiCommands['expandAll'] = (...a) => this.ai.expandAll(...a);
	saveResearch: TaskAiCommands['saveResearch'] = (...a) =>
		this.ai.saveResearch(...a);
	updateWithPrompt: TaskAiCommands['updateWithPrompt'] = (...a) =>
		this.ai.updateWithPrompt(...a);

	/**
	 * What `update <id>` and the MCP `update_task` tool run: set `title`,
	 * `priority`, `testStrategy` and `assignee` ('' clears it) as given,
	 * then rewrite the task with the AI or merge `metadata`
	 * (`updateWithPrompt`), which starts from the values just saved. The
	 * fields are checked and saved first, so a bad value fails before the AI
	 * call is paid for. Throws VALIDATION_ERROR when there is nothing to do. A subtask ID (`3.2`)
	 * works only without a prompt or metadata.
	 * @returns `edited` when a field was set; `update` unless only edited
	 */
	async updateTask(
		input: UpdateTaskInput & FieldEditInput,
		hooks: UpdateHooks & { onEdited?: (item: Task | Subtask) => void } = {}
	): Promise<{ edited?: Task | Subtask; update?: UpdateTaskResult }> {
		const { title, priority, assignee, testStrategy, ...rest } = input;
		const fields = fieldEdits({ title, priority, assignee, testStrategy });
		const hasPrompt = Boolean(rest.prompt?.trim());
		if (!hasPrompt && !rest.metadata && !fields) {
			throw Object.assign(
				new TaskGraphError(
					'Nothing to update: give a prompt, metadata, a title, a priority, a test strategy or an assignee',
					ERROR_CODES.VALIDATION_ERROR
				),
				{ hint: 'Say what changed, or set a field directly' }
			);
		}
		const rewrites = hasPrompt || Boolean(rest.metadata);
		// updateWithPrompt takes only top-level IDs: refuse before editing
		if (rewrites && String(rest.id).includes('.')) {
			throw Object.assign(
				new TaskGraphError(
					`Task ${rest.id} is a subtask`,
					ERROR_CODES.VALIDATION_ERROR
				),
				{ hint: 'Update subtasks with `taskgraph update-subtask`' }
			);
		}
		let edited: Task | Subtask | undefined;
		if (fields) {
			edited = await this.modifyTask(rest.id, () => fields, rest.tag);
			hooks.onEdited?.(edited);
		}
		if (!rewrites) return { edited };
		return { edited, update: await this.updateWithPrompt(rest, hooks) };
	}
	updateFrom: TaskAiCommands['updateFrom'] = (...a) => this.ai.updateFrom(...a);
	parsePrd: TaskAiCommands['parsePrd'] = (...a) => this.ai.parsePrd(...a);
	parsePrdTarget: TaskAiCommands['parsePrdTarget'] = (...a) =>
		this.ai.parsePrdTarget(...a);
	prdHasNewSections: TaskAiCommands['prdHasNewSections'] = (...a) =>
		this.ai.prdHasNewSections(...a);
	findPrdGaps: TaskAiCommands['findPrdGaps'] = (...a) =>
		this.ai.findPrdGaps(...a);
	generateObject: TaskAiCommands['generateObject'] = (...a) =>
		this.ai.generateObject(...a);

	/**
	 * Change one task or subtask (`1` or `1.2`) in a single locked
	 * read-modify-write: `change` gets the item as stored now and returns the
	 * fields to set, so a change saved meanwhile isn't overwritten
	 * @returns The item as saved
	 */
	modifyTask(
		taskId: string | number,
		change: (task: Task | Subtask, isSubtask: boolean) => TaskFieldUpdates,
		tag?: string
	): Promise<Task | Subtask> {
		return this.taskService.modifyTask(String(taskId), change, tag);
	}

	// ===== Status changes and their done gates (TaskStatusCommands) =====

	updateStatus: TaskStatusCommands['updateStatus'] = (...a) =>
		this.statuses.updateStatus(...a);
	updateStatuses: TaskStatusCommands['updateStatuses'] = (...a) =>
		this.statuses.updateStatuses(...a);

	// ===== Checklist, commits, PRD section (TaskDetailReads) =====

	getChecklist: TaskDetailReads['getChecklist'] = (...a) =>
		this.details.getChecklist(...a);
	getCommits: TaskDetailReads['getCommits'] = (...a) =>
		this.details.getCommits(...a);
	getPrdSection: TaskDetailReads['getPrdSection'] = (...a) =>
		this.details.getPrdSection(...a);
	loadChecklist: TaskDetailReads['loadChecklist'] = (...a) =>
		this.details.loadChecklist(...a);
	updateChecklist: TaskDetailReads['updateChecklist'] = (...a) =>
		this.details.updateChecklist(...a);

	/**
	 * Set active tag
	 */
	async setActiveTag(tag: string): Promise<void> {
		return this.taskService.setActiveTag(tag);
	}

	// ===== Tag management (TaskTagCommands) =====

	createTag: TaskTagCommands['createTag'] = (...a) => this.tags.createTag(...a);
	createTagFromBranch: TaskTagCommands['createTagFromBranch'] = (...a) =>
		this.tags.createTagFromBranch(...a);
	deleteTag: TaskTagCommands['deleteTag'] = (...a) => this.tags.deleteTag(...a);
	useTag: TaskTagCommands['useTag'] = (...a) => this.tags.useTag(...a);
	renameTag: TaskTagCommands['renameTag'] = (...a) => this.tags.renameTag(...a);
	copyTag: TaskTagCommands['copyTag'] = (...a) => this.tags.copyTag(...a);
	getTagsWithStats: TaskTagCommands['getTagsWithStats'] = (...a) =>
		this.tags.getTagsWithStats(...a);
	listTags: TaskTagCommands['listTags'] = (...a) => this.tags.listTags(...a);

	// ========== Watch ==========

	/**
	 * Watch for changes to tasks
	 * Uses fs.watch on tasks.json with debouncing
	 *
	 * @param callback - Function called when tasks change
	 * @param options - Watch options (debounce, tag)
	 * @returns Subscription handle with unsubscribe method
	 */
	async watch(
		callback: (event: WatchEvent) => void,
		options?: WatchOptions
	): Promise<WatchSubscription> {
		const storage = this.taskService.getStorage();
		return storage.watch(callback, options);
	}

	// ========== Task File Generation ==========

	/**
	 * Generate individual task markdown files from tasks.json
	 * This writes .md files for each task in the tasks directory.
	 *
	 * @param options - Generation options (tag, outputDir)
	 * @returns Result with count of generated files and cleanup info
	 */
	async generateTaskFiles(
		options?: GenerateTaskFilesOptions
	): Promise<GenerateTaskFilesResult> {
		return this.taskFileGenerator.generateTaskFiles(options);
	}

	// ========== Cleanup ==========

	/**
	 * Close and cleanup resources
	 * Releases file locks and other storage resources
	 */
	async close(): Promise<void> {
		await this.taskService.close();
	}
}
