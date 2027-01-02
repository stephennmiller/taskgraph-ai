/**
 * @fileoverview Add a list of tasks written as JSON, such as an approved plan
 * an agent split up. No AI call: each task is saved as written. The whole
 * list is checked first and saved in one write, so a mistake adds nothing.
 */

import path from 'node:path';
import { z } from 'zod';
import { TASKGRAPH_TASKS_FILE } from '../../../common/constants/paths.js';
import {
	ERROR_CODES,
	TaskGraphError
} from '../../../common/errors/taskgraph-error.js';
import type { IStorage } from '../../../common/interfaces/storage.interface.js';
import type { Task } from '../../../common/types/index.js';
import { parseJson } from '../../../common/utils/parse-json.js';
import { AiConfig } from '../../ai/config-ai-host.js';
import type { ConfigManager } from '../../config/managers/config-manager.js';
import { findCycles } from '../../dependencies/dependency-graph.js';
import {
	assignMetadata,
	reconcileDependencySources
} from '../../dependencies/dependency-provenance.js';
import { mergeNewTaskDependencies } from '../../dependencies/new-task-dependencies.js';
import { normalizeAcceptanceCriteria } from '../utils/acceptance-criteria.js';
import { nextTaskId, readArchivedIdsSync } from '../utils/archive.js';
import { resolvePriority, withHint } from './add-task.service.js';

const FORMAT_HINT = 'Run `taskgraph add-task --help` for the format';

/** A subtask ID must be a string: as a JSON number, 3.10 is 3.1 */
const idSchema = z.union([z.string().trim().min(1), z.int()], {
	error: 'Use a whole number or text, such as 3, "3.2" or "login"'
});

/** Strict, so a misspelled field is refused instead of dropped */
const listedTaskSchema = z.strictObject({
	/** The task's name in this list; the saved task gets its own ID */
	id: idSchema.optional(),
	title: z.string().trim().min(1),
	description: z.string().optional(),
	details: z.string().optional(),
	testStrategy: z.string().optional(),
	priority: z.string().optional(),
	acceptanceCriteria: z.array(z.string().trim().min(1)).optional(),
	/** IDs in this list, or of tasks already in the tag */
	dependencies: z.array(idSchema).optional()
});

const listSchema = z.strictObject({ tasks: z.array(listedTaskSchema).min(1) });

type ListedTask = z.infer<typeof listedTaskSchema>;

export interface AddTasksResult {
	/** As saved, in list order */
	tasks: Task[];
	tag: string;
}

/** Read the list, naming the first task and field that is wrong */
function parseList(json: string): ListedTask[] {
	let data: unknown;
	try {
		data = parseJson(json);
	} catch (error) {
		throw withHint(
			`The task list isn't valid JSON: ${(error as Error).message}`,
			FORMAT_HINT
		);
	}
	const parsed = listSchema.safeParse(
		Array.isArray(data) ? { tasks: data } : data
	);
	if (parsed.success) return parsed.data.tasks;
	const [issue] = parsed.error.issues;
	const [, index, ...field] = issue.path;
	const where =
		typeof index === 'number'
			? `Task ${index + 1} in the list${field.length ? `, ${field.join('.')}` : ''}: `
			: 'The task list needs a "tasks" array with at least one task: ';
	throw withHint(`${where}${issue.message}`, FORMAT_HINT);
}

/** List ID → the ID the task is saved under */
function numberTasks(list: ListedTask[], firstId: number): Map<string, string> {
	const ids = new Map<string, string>();
	list.forEach((task, index) => {
		if (task.id === undefined) return;
		const key = String(task.id);
		if (ids.has(key)) {
			throw withHint(
				`Two tasks in the list have the id "${key}"`,
				'Give each task its own id'
			);
		}
		ids.set(key, String(firstId + index));
	});
	return ids;
}

export class AddTasksService {
	constructor(
		private readonly storage: () => IStorage,
		private readonly configManager: ConfigManager
	) {}

	async add(
		json: string,
		options: { tag?: string; onWarning?: (message: string) => void } = {}
	): Promise<AddTasksResult> {
		const list = parseList(json);
		const tag = options.tag || this.configManager.getActiveTag();
		const warnings = new Set<string>();
		const aiConfig = new AiConfig(this.configManager, (level, message) => {
			if (level === 'warn') warnings.add(message);
		});
		const priorities = list.map((task) =>
			resolvePriority(task.priority, aiConfig, (message) =>
				warnings.add(message)
			)
		);
		for (const message of warnings) options.onWarning?.(message);

		const tasks = await this.storage().mutateTags((tags) => {
			// A missing file starts as an empty master tag; any other tag must exist
			if (!tags.has(tag) && !(tags.size === 0 && tag === 'master')) {
				throw new TaskGraphError(
					`Tag "${tag}" not found.`,
					ERROR_CODES.NOT_FOUND
				);
			}
			const current = tags.get(tag) ?? [];
			const added = this.build(list, priorities, current, tag);
			tags.set(tag, [...current, ...added]);
			return { changed: [tag], result: added };
		});
		return { tasks, tag };
	}

	/** The tasks to save, given the tag's tasks as the file has them now */
	private build(
		list: ListedTask[],
		priorities: string[],
		current: Task[],
		tag: string
	): Task[] {
		// Above every archived and removed ID too, so none is used twice
		const { highestId } = readArchivedIdsSync(
			path.join(this.configManager.getProjectRoot(), TASKGRAPH_TASKS_FILE),
			tag
		);
		const firstId = nextTaskId(
			current.map((task) => task.id),
			highestId
		);
		const listIds = numberTasks(list, firstId);
		const existingIds = current.flatMap((task) => [
			String(task.id),
			...(task.subtasks ?? []).map((sub) => `${task.id}.${sub.id}`)
		]);
		const existing = new Set(existingIds);
		const now = new Date().toISOString();

		const added = list.map((listed, index) => {
			const missing: string[] = [];
			const explicit = (listed.dependencies ?? []).map((dep) => {
				const key = String(dep);
				const listId = listIds.get(key);
				if (listId && existing.has(key)) {
					throw withHint(
						`"${listed.title}" depends on ${key}, which is both a task in the list and a task in tag '${tag}'`,
						'Use names as ids in the list, such as "login"'
					);
				}
				// Checked before the new IDs count as known, or a typo could match one
				if (!listId && !existing.has(key)) missing.push(key);
				return listId ?? key;
			});
			if (missing.length > 0) {
				throw withHint(
					`"${listed.title}" depends on ${missing.join(', ')}, which isn't in the list or in tag '${tag}'`,
					'Run `taskgraph list` to see task IDs'
				);
			}
			const { dependencies } = mergeNewTaskDependencies({
				explicit,
				existingIds: [...existingIds, ...listIds.values()]
			});
			const criteria = normalizeAcceptanceCriteria(listed.acceptanceCriteria);
			const task = {
				id: String(firstId + index),
				title: listed.title,
				description: listed.description ?? '',
				details: listed.details ?? '',
				testStrategy: listed.testStrategy ?? '',
				status: 'pending',
				dependencies,
				priority: priorities[index],
				subtasks: [],
				...(criteria.length > 0 && { acceptanceCriteria: criteria }),
				createdAt: now
			} as unknown as Task;
			assignMetadata(task, reconcileDependencySources(task, { dependencies }));
			return task;
		});

		// Nothing already saved can depend on a new task, so a loop is in the list
		const itself = added.find((task) =>
			task.dependencies.some((dep) => String(dep) === String(task.id))
		);
		const [loop] = itself ? [[String(itself.id)]] : findCycles(added);
		if (loop) {
			const titles = loop.map(
				(id) => `"${added.find((task) => String(task.id) === id)?.title}"`
			);
			throw withHint(
				itself
					? `${titles[0]} depends on itself`
					: `These tasks wait on each other: ${titles.join(', ')}`,
				'Remove one of their dependencies'
			);
		}
		return added;
	}
}
