/**
 * @fileoverview IDs and dependencies for the tasks parse-prd generates.
 */

/** A task as the model returned it: its own ID and the IDs it depends on */
export interface GeneratedTaskIds {
	id: number;
	dependencies?: unknown;
}

export interface NumberGeneratedTasksOptions {
	/** The first ID the prompt told the model to use */
	promptStartId: number;
	/**
	 * The first ID the new tasks get. Above promptStartId when tasks were
	 * added to the tag while the model ran
	 */
	startId: number;
	/** IDs of the tasks in the tag now, live or archived */
	existingIds: Iterable<string | number>;
}

/**
 * Final IDs and dependencies for generated tasks. The tasks are numbered
 * from `startId` in the order the model returned them. A dependency below
 * `promptStartId` that names a task in the tag stays as it is: the prompt
 * offered those as existing tasks, and renumbering the new tasks doesn't move
 * them. A model that numbered from 1 instead means its own tasks by every ID.
 * Any other dependency names a generated task and follows it to its new ID.
 * A dependency on nothing, or on a task that isn't lower, is dropped.
 */
export function numberGeneratedTasks(
	tasks: GeneratedTaskIds[],
	options: NumberGeneratedTasksOptions
): Array<{ id: number; dependencies: number[] }> {
	const { promptStartId, startId } = options;
	const existing = new Set(Array.from(options.existingIds, String));
	const numberedFromPrompt = tasks[0]?.id === promptStartId;
	const newIds = new Map(
		tasks.map((task, index) => [task.id, startId + index])
	);

	return tasks.map((task, index) => {
		const id = startId + index;
		const dependencies = new Set<number>();
		for (const dep of Array.isArray(task.dependencies)
			? task.dependencies
			: []) {
			const target =
				numberedFromPrompt &&
				typeof dep === 'number' &&
				dep < promptStartId &&
				existing.has(String(dep))
					? dep
					: newIds.get(dep as number);
			if (target !== undefined && target < id) dependencies.add(target);
		}
		return { id, dependencies: [...dependencies] };
	});
}

/**
 * The tag's tasks for the parse-prd prompt when appending, one per line
 * (`- 3: Set up auth`), so the model can depend on real ones. Only the
 * `limit` highest IDs are listed.
 * shortcut: only the newest tasks, to bound the prompt; rank by relevance if
 * models miss older ones
 */
export function formatExistingTaskList(
	tasks: Array<{ id: string | number; title?: string }>,
	limit = 100
): string {
	const sorted = [...tasks].sort((a, b) => Number(a.id) - Number(b.id));
	const shown = sorted.slice(-limit);
	const lines = shown.map(
		(task) => `- ${task.id}: ${(task.title ?? '').replace(/\s+/g, ' ').trim()}`
	);
	const hidden = sorted.length - shown.length;
	if (hidden > 0) lines.push(`(${hidden} earlier tasks not listed)`);
	return lines.join('\n');
}

/** What a generated task says about its work, as the model wrote it */
export interface GeneratedTaskText {
	details?: unknown;
	testStrategy?: unknown;
	acceptanceCriteria?: unknown;
	files?: Array<{ path: string; action: string }>;
}

/** Matches `name` as a whole path in text, not part of a longer one */
function filePattern(name: string): RegExp {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`(?<![\\w-])(?<![\\w-]/)${escaped}(?![\\w/-]|\\.\\w)`);
}

/**
 * Add the dependencies a task's own text needs (#1185). When a task's
 * details, test strategy or acceptance criteria name a file that another
 * generated task creates (its `files` with action `create`, by path or by a
 * file name only one task creates), and it doesn't already depend on that
 * task directly or through others, it depends on it now. Every dependency
 * points to a lower ID, so adding one can't make a loop. A task that names
 * a file a later task creates is reported to `warn` instead: depending on
 * it would point forward.
 * @param tasks - The tasks as the model returned them
 * @param numbered - Their final IDs and dependencies (numberGeneratedTasks), changed in place
 * @param warn - Told about each file a later task creates
 */
export function addFileDependencies(
	tasks: GeneratedTaskText[],
	numbered: Array<{ id: number; dependencies: number[] }>,
	warn: (message: string) => void = () => {}
): void {
	const creator = new Map<string, number>();
	// A file name two tasks create names neither (-1)
	const byBaseName = new Map<string, number>();
	tasks.forEach((task, index) => {
		for (const file of Array.isArray(task.files) ? task.files : []) {
			const path = file.path.replace(/^\.\//, '');
			// A path with no name in it ("./", ".") would match almost any text
			if (file.action !== 'create' || !/\w/.test(path) || creator.has(path)) {
				continue;
			}
			creator.set(path, index);
			const base = path.slice(path.lastIndexOf('/') + 1);
			if (base !== path && base.includes('.')) {
				byBaseName.set(base, byBaseName.has(base) ? -1 : index);
			}
		}
	});
	for (const [base, owner] of byBaseName) {
		if (owner >= 0 && !creator.has(base)) creator.set(base, owner);
	}
	if (creator.size === 0) return;
	const patterns = [...creator].map(
		([name, owner]) => [name, owner, filePattern(name)] as const
	);

	const firstId = numbered[0].id;
	// Iterative: dependencies on tasks outside this batch can't lead back into it
	const reaches = (from: number, to: number): boolean => {
		const stack = [from];
		const seen = new Set<number>();
		while (stack.length) {
			const index = stack.pop() as number;
			for (const dep of numbered[index].dependencies) {
				const next = dep - firstId;
				if (next === to) return true;
				if (next >= 0 && !seen.has(next)) {
					seen.add(next);
					stack.push(next);
				}
			}
		}
		return false;
	};

	tasks.forEach((task, index) => {
		const criteria = Array.isArray(task.acceptanceCriteria)
			? task.acceptanceCriteria
			: [];
		const text = [task.details, task.testStrategy, ...criteria]
			.filter((part): part is string => typeof part === 'string')
			.join('\n');
		const named = new Map<number, string>();
		for (const [name, owner, pattern] of patterns) {
			if (owner !== index && !named.has(owner) && pattern.test(text)) {
				named.set(owner, name);
			}
		}
		const { id, dependencies } = numbered[index];
		// Latest first, so an earlier task reached through a later one isn't added too
		for (const owner of [...named.keys()].sort((a, b) => b - a)) {
			if (owner > index) {
				warn(
					`Task ${id} names ${named.get(owner)}, which task ${numbered[owner].id} creates later; task ${id} may need to come after it`
				);
			} else if (!reaches(index, owner)) {
				dependencies.push(numbered[owner].id);
			}
		}
	});
}
