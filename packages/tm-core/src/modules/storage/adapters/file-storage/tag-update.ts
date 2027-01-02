/**
 * @fileoverview Pure helpers that build the tasks.json contents for one tag
 */

import {
	ERROR_CODES,
	errorWithHint,
	TaskGraphError
} from '../../../../common/errors/taskgraph-error.js';
import type { MutateTags } from '../../../../common/interfaces/storage.interface.js';
import type { Task, TaskMetadata } from '../../../../common/types/index.js';
import { getOwnKey, setOwnKey } from '../../../../common/utils/own-key.js';
import { highestTaskId } from '../../../tasks/utils/archive.js';
import {
	type ParentDoneGuard,
	settleChangedParents,
	subtaskShapes
} from '../../../tasks/utils/parent-status.js';
import {
	assertDependencyLists,
	assertNoNewTaskProblems,
	knownTaskProblems,
	namingBadDependencies
} from '../../../tasks/validation/stored-tasks.js';
import type { FormatHandler } from './format-handler.js';
import { withSchemaVersion } from './schema-version.js';

/** See ProgressStore.writeTags */
export interface TagsProgress {
	overlay(tag: string, stored: Task[]): Task[];
	split(tag: string, tasks: Task[]): Task[];
}

export function buildTagMetadata(tag: string): TaskMetadata {
	return { version: '1.0.0', tags: [tag] };
}

/**
 * Summary keys older builds wrote on every save. Two branches that both
 * saved conflicted on them in a plain `git merge`, so they're dropped (#1209)
 */
const DROPPED_METADATA_KEYS = ['lastModified', 'taskCount', 'completedCount'];

/**
 * The tag's new metadata over what it had, so keys other writers keep there
 * (`created`, `description`, parse-prd's `prdSections`) survive a save
 */
function mergeTagMetadata(
	metadata: TaskMetadata,
	existing: TaskMetadata | null | undefined
): TaskMetadata & { schemaVersion: number } {
	const kept = existing && typeof existing === 'object' ? existing : {};
	// After the merge: mutateTagsIn passes the old metadata in `metadata` too
	const merged = { ...kept, ...metadata };
	for (const key of DROPPED_METADATA_KEYS)
		delete (merged as Record<string, unknown>)[key];
	return withSchemaVersion(merged, existing);
}

/**
 * The metadata a save gives a tag, for writers that add a tag without one:
 * `format --check` then finds nothing to change
 * @param section - The new tag's `{ tasks, metadata }`
 */
export function savedTagMetadata(
	tag: string,
	section: { tasks: unknown; metadata: object }
): TaskMetadata {
	return mergeTagMetadata(
		{ ...buildTagMetadata(tag), highestId: highestTaskId(section) },
		section.metadata as TaskMetadata
	);
}

/** Put `tasks` under `resolvedTag` in the parsed file contents */
export function applyTagUpdate(
	formatHandler: FormatHandler,
	existingData: any,
	resolvedTag: string,
	tasks: Task[],
	metadata: TaskMetadata
): any {
	const normalizedTasks = normalizeTaskIds(tasks);
	const legacy = formatHandler.detectFormat(existingData) === 'legacy';
	const previous = legacy
		? getOwnKey(existingData, resolvedTag)
		: resolvedTag === 'master'
			? existingData
			: undefined;
	// The high-water mark: a removed task's ID stays used (#1040)
	const withHighestId = {
		...metadata,
		highestId: Math.max(
			highestTaskId(previous),
			highestTaskId({ tasks: normalizedTasks })
		)
	};

	if (legacy) {
		// Legacy format - update/add the tag
		setOwnKey(existingData, resolvedTag, {
			tasks: normalizedTasks,
			metadata: mergeTagMetadata(withHighestId, previous?.metadata)
		});
		return existingData;
	}
	if (resolvedTag === 'master') {
		// Standard format for master tag
		return {
			tasks: normalizedTasks,
			metadata: mergeTagMetadata(withHighestId, previous?.metadata)
		};
	}
	// Convert to legacy format when adding non-master tags
	const masterTasks = existingData.tasks || [];
	// Not the new tag's metadata: its prdSections would make master's next append skip sections
	return {
		master: {
			tasks: masterTasks,
			metadata: mergeTagMetadata(
				buildTagMetadata('master'),
				existingData.metadata
			)
		},
		[resolvedTag]: {
			tasks: normalizedTasks,
			metadata: withSchemaVersion(withHighestId)
		}
	};
}

/**
 * Throw unless a write may save `tag` in the parsed file. With `requireTag`
 * the file must have it (it was deleted or renamed since the caller read
 * it). Master it must always have: a missing master reads as the first tag,
 * so saving it would copy that tag (#556)
 */
export function checkWritableTag(
	formatHandler: FormatHandler,
	data: any,
	tag: string,
	requireTag: boolean,
	filePath: string
): void {
	if (formatHandler.extractTags(data).includes(tag)) return;
	if (requireTag) {
		throw new TaskGraphError(
			`Tag "${tag}" no longer exists in ${filePath}`,
			ERROR_CODES.NOT_FOUND
		);
	}
	if (tag === 'master') {
		throw errorWithHint(
			ERROR_CODES.NOT_FOUND,
			`Tag "master" isn't in tasks.json`,
			'Switch with `taskgraph tags use <tag>`; `taskgraph tags` lists them'
		);
	}
}

const LEADING_TASK_KEYS = [
	'title',
	'description',
	'status',
	'priority',
	'dependencies',
	'details',
	'testStrategy'
];
const TRAILING_TASK_KEYS = [
	'subtasks',
	'updatedAt',
	'createdAt',
	'parentId',
	'id'
];

/**
 * The task's keys in one fixed order: the main fields, the rest by name, and
 * `id` last. A line that never changes then follows every edit to a task, so
 * appending a task after it, whose `}` becomes `},`, still merges cleanly in
 * plain git (#1209)
 */
function inKeyOrder<T extends object>(task: T): T {
	const keys = Object.keys(task);
	const middle = keys
		.filter(
			(key) =>
				!LEADING_TASK_KEYS.includes(key) && !TRAILING_TASK_KEYS.includes(key)
		)
		.sort();
	const order = [
		...LEADING_TASK_KEYS.filter((key) => keys.includes(key)),
		...middle,
		...TRAILING_TASK_KEYS.filter((key) => keys.includes(key))
	];
	return Object.fromEntries(
		order.map((key) => [key, task[key as keyof T]])
	) as T;
}

/**
 * Normalize task and subtask IDs to strings and put their keys in a fixed order
 * Note: Uses spread operator to preserve all task properties including user-defined metadata
 */
function normalizeTaskIds(tasks: Task[]): Task[] {
	return tasks.map((task) => {
		// Only the task's own: a subtask's are saved as they are
		assertDependencyLists([{ ...task, subtasks: [] }]);
		return inKeyOrder({
			...task,
			id: String(task.id), // Task IDs are strings
			dependencies: task.dependencies?.map((dep) => String(dep)) || [],
			subtasks:
				task.subtasks?.map((subtask) =>
					inKeyOrder({
						...subtask,
						id: String(subtask.id), // Subtask IDs are strings since schema version 2
						parentId: String(subtask.parentId ?? task.id) // Parent ID is string (Task ID); older files omit it
					})
				) || []
		});
	});
}

/**
 * Run a MutateTags change on the parsed file contents: it gets every tag's
 * tasks (a file without tags has only master) and the tags it names are
 * written back, each parent whose subtasks changed settled first
 * (settleChangedParents). A status, priority or ID problem the change added
 * to a tag is refused (assertNoNewTaskProblems)
 * @param progress - In `github.progress: "github"`, lays the cache over each
 *   tag's tasks before the change and splits a changed tag's back out after
 */
export async function mutateTagsIn<R>(
	formatHandler: FormatHandler,
	data: any,
	mutate: MutateTags<R>,
	guardDone?: ParentDoneGuard,
	progress?: TagsProgress
): Promise<{ data: any; result: R }> {
	const names =
		formatHandler.detectFormat(data) === 'legacy'
			? formatHandler.extractTags(data)
			: ['master'];
	const tags = new Map(
		names.map((tag) => {
			const tasks = formatHandler.extractTasks(data, tag);
			return [tag, progress ? progress.overlay(tag, tasks) : tasks];
		})
	);
	const metadata = new Map<string, Record<string, unknown>>(
		names.map((tag) => [tag, { ...formatHandler.extractMetadata(data, tag) }])
	);
	const before = new Map(
		names.map((tag) => [tag, subtaskShapes(tags.get(tag) ?? [])])
	);
	const known = new Map(
		names.map((tag) => [tag, knownTaskProblems(tags.get(tag))])
	);
	return namingBadDependencies([...tags.values()], async () => {
		const { changed, result } = await mutate(tags, metadata);
		for (const tag of new Set(changed)) {
			const shapes = before.get(tag);
			if (shapes) settleChangedParents(shapes, tags.get(tag) ?? [], guardDone);
			assertNoNewTaskProblems(known.get(tag) ?? new Set(), tags.get(tag), tag);
			// A missing or empty file starts tagged, as the legacy writers create it
			if (!data || Object.keys(data).length === 0) {
				data = {};
				setOwnKey(data, tag, { tasks: [], metadata: {} });
			}
			const tasks = progress
				? progress.split(tag, tags.get(tag) ?? [])
				: (tags.get(tag) ?? []);
			data = applyTagUpdate(formatHandler, data, tag, tasks, {
				...metadata.get(tag),
				...buildTagMetadata(tag)
			} as TaskMetadata);
		}
		return { data, result };
	});
}
