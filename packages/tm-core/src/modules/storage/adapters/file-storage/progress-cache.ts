/**
 * @fileoverview The progress cache for `github.progress: "github"`
 * (experimental, #1228): status, updatedAt, assignee, claim keys and the
 * GitHub link live in the gitignored .taskgraph/progress.json, keyed by tag
 * and task or subtask ID ("3", "3.2"), and are laid over the plan in
 * tasks.json on every read. tasks.json keeps a frozen copy of those fields,
 * which nothing in this mode writes, so status changes leave it untouched.
 */

import { isDeepStrictEqual } from 'node:util';
import type { Subtask, Task } from '../../../../common/types/index.js';
import { CLAIM_KEYS } from '../../../tasks/utils/claim.js';
import type { FileOperations } from './file-operations.js';
import type { TagsProgress } from './tag-update.js';

/** Where task progress is kept (`github.progress`) */
export type ProgressMode = 'file' | 'github';

type Item = Task | Subtask;

/** One task's or subtask's progress fields, as progress.json holds them */
interface ProgressRecord {
	status?: Task['status'];
	updatedAt?: string;
	assignee?: string;
	metadata?: Record<string, unknown>;
	/** Changed here and not yet on GitHub: the outbox the GitHub sync drains */
	pending?: true;
}

/** progress.json: tag -> task or subtask ID -> entry */
type ProgressData = Record<string, Record<string, ProgressRecord>>;

const FIELDS = ['status', 'updatedAt', 'assignee'] as const;
const META_KEYS = ['github', ...CLAIM_KEYS];
/** What tasks.json gets for a task this mode adds */
const NEW_TASK: ProgressRecord = { status: 'pending' };

/** progress.json as read, with maps safe for any tag or ID key */
function toProgressData(raw: unknown): ProgressData {
	const data: ProgressData = Object.create(null);
	if (!raw || typeof raw !== 'object') return data;
	for (const [tag, entries] of Object.entries(raw)) {
		if (entries && typeof entries === 'object') {
			data[tag] = Object.assign(Object.create(null), entries);
		}
	}
	return data;
}

function progressOf(item: Item): ProgressRecord {
	const entry: ProgressRecord = {};
	for (const field of FIELDS) {
		if (item[field] !== undefined) (entry as any)[field] = item[field];
	}
	const metadata = Object.fromEntries(
		Object.entries(item.metadata ?? {}).filter(([key]) =>
			META_KEYS.includes(key)
		)
	);
	if (Object.keys(metadata).length > 0) entry.metadata = metadata;
	return entry;
}

/** `item` with its progress fields replaced by `entry`'s, keeping key order */
function withProgress<T extends Item>(item: T, entry: ProgressRecord): T {
	const out: any = { ...item };
	for (const field of FIELDS) {
		if (entry[field] === undefined) delete out[field];
		else out[field] = entry[field];
	}
	const metadata: Record<string, unknown> = { ...item.metadata };
	for (const key of META_KEYS) {
		if (entry.metadata?.[key] === undefined) delete metadata[key];
		else metadata[key] = entry.metadata[key];
	}
	if (Object.keys(metadata).length > 0) out.metadata = metadata;
	else delete out.metadata;
	return out;
}

/** Each task and subtask through `each`, with its key in progress.json */
function mapItems(
	tasks: Task[],
	each: <T extends Item>(item: T, key: string) => T
): Task[] {
	return tasks.map((task) => {
		const id = String(task.id);
		const subtasks = task.subtasks?.map((s) => each(s, `${id}.${s.id}`));
		const mapped = each(task, id);
		return subtasks ? { ...mapped, subtasks } : mapped;
	});
}

const entryFor = (entries: Record<string, ProgressRecord>, key: string) =>
	Object.hasOwn(entries, key) ? entries[key] : undefined;

/** The tasks as this clone sees them: tasks.json with the cache laid over */
function overlayProgress(
	tasks: Task[],
	entries: Record<string, ProgressRecord> | undefined
): Task[] {
	if (!entries) return tasks;
	return mapItems(tasks, (item, key) => {
		const entry = entryFor(entries, key);
		return entry ? withProgress(item, entry) : item;
	});
}

/**
 * Split a change into progress and plan. Each item whose progress fields
 * differ from `before` gets a pending cache entry; the tasks for tasks.json
 * keep `stored`'s frozen fields, and a new item gets status pending.
 * @returns The tag's new entries, and the tasks for tasks.json, or null
 *   when they equal `stored` (a progress-only change)
 */
function splitProgress(
	stored: Task[],
	before: Task[],
	after: Task[],
	entries: Record<string, ProgressRecord> = Object.create(null)
): { tasks: Task[] | null; entries: Record<string, ProgressRecord> } {
	const index = (tasks: Task[]) => {
		const items = new Map<string, Item>();
		mapItems(tasks, (item, key) => (items.set(key, item), item));
		return items;
	};
	const frozen = index(stored);
	const was = index(before);
	const next = Object.assign(Object.create(null), entries);
	const kept = new Set<string>();
	const tasks = mapItems(after, (item, key) => {
		kept.add(key);
		const progress = progressOf(item);
		const prior = was.get(key);
		const old = prior && progressOf(prior);
		if (!old || !isDeepStrictEqual(progress, old)) {
			// A new link base or claim alone is not news for GitHub
			const sent =
				!old || !isDeepStrictEqual(outgoing(progress), outgoing(old));
			next[key] =
				sent || entryFor(next, key)?.pending
					? { ...progress, pending: true }
					: progress;
		}
		const file = frozen.get(key);
		return withProgress(item, file ? progressOf(file) : NEW_TASK);
	});
	for (const key of was.keys()) if (!kept.has(key)) delete next[key];
	return {
		tasks: isDeepStrictEqual(tasks, stored) ? null : tasks,
		entries: next
	};
}

/** What GitHub gets from an entry: its status and assignee */
export type SentProgress = Pick<ProgressRecord, 'status' | 'assignee'>;

const outgoing = ({ status, assignee }: ProgressRecord): SentProgress => ({
	status,
	assignee
});

/** progress.json for one FileStorage; in mode 'file' it is never touched */
export class ProgressStore {
	constructor(
		private readonly fileOps: FileOperations,
		private readonly filePath: string,
		readonly mode: ProgressMode
	) {}

	private async read(): Promise<ProgressData> {
		try {
			return toProgressData(await this.fileOps.readJson(this.filePath));
		} catch (error: any) {
			if (error.code !== 'ENOENT') throw error;
			return toProgressData(undefined);
		}
	}

	/** A tag's tasks as this clone sees them */
	async overlay(tag: string, tasks: Task[]): Promise<Task[]> {
		if (this.mode === 'file') return tasks;
		return overlayProgress(tasks, (await this.read())[tag]);
	}

	/** The keys of the entries not yet on GitHub (the outbox), by tag */
	async pendingKeys(): Promise<Map<string, string[]>> {
		const out = new Map<string, string[]>();
		if (this.mode === 'file') return out;
		for (const [tag, entries] of Object.entries(await this.read())) {
			const keys = Object.keys(entries).filter((key) => entries[key]?.pending);
			if (keys.length > 0) out.set(tag, keys);
		}
		return out;
	}

	/**
	 * Take entries out of the outbox once GitHub has them: each key whose
	 * entry still holds the status and assignee sent. One changed meanwhile
	 * stays pending
	 */
	async settle(
		tag: string,
		sent: ReadonlyMap<string, SentProgress>
	): Promise<void> {
		if (this.mode === 'file' || sent.size === 0) return;
		let changed = false;
		await this.fileOps.modifyJson(
			this.filePath,
			(raw: unknown) => {
				const data = toProgressData(raw);
				const entries = Object.hasOwn(data, tag) ? data[tag] : undefined;
				for (const [key, values] of sent) {
					const entry = entries && entryFor(entries, key);
					if (
						!entries ||
						!entry?.pending ||
						!isDeepStrictEqual(outgoing(entry), outgoing(values))
					) {
						continue;
					}
					const { pending: _, ...rest } = entry;
					entries[key] = rest;
					changed = true;
				}
				return data;
			},
			{ skipWrite: () => !changed }
		);
	}

	/**
	 * `github progress on|off`, under tasks.json's lock (FileStorage
	 * .switchProgress). To 'github': each item's progress is cached, and
	 * tasks.json keeps only its status and updatedAt. When the mode is
	 * already 'github' (a re-run) the entries the cache has stay. To 'file':
	 * the cache is laid back over tasks.json; a no-op when the mode is
	 * already 'file', since the cache may be stale then. progress.json stays.
	 * @param tags Each tag's tasks as stored; the changed ones are replaced
	 * @returns The tags whose tasks changed
	 */
	async switchTo(
		to: ProgressMode,
		tags: Map<string, Task[]>
	): Promise<string[]> {
		if (to === 'file' && this.mode === 'file') return [];
		const changed: string[] = [];
		const update = (tag: string, tasks: Task[]) => {
			if (isDeepStrictEqual(tasks, tags.get(tag))) return;
			tags.set(tag, tasks);
			changed.push(tag);
		};
		await this.fileOps.modifyJson(
			this.filePath,
			(raw: unknown) => {
				const data = toProgressData(raw);
				for (const [tag, stored] of tags) {
					const entries = Object.hasOwn(data, tag) ? data[tag] : undefined;
					if (to === 'file') {
						update(tag, overlayProgress(stored, entries));
						continue;
					}
					const next: Record<string, ProgressRecord> = Object.create(null);
					const kept = this.mode === 'github' ? entries : undefined;
					const plan = mapItems(stored, (item, key) => {
						next[key] = (kept && entryFor(kept, key)) ?? progressOf(item);
						return withProgress(item, {
							status: item.status,
							updatedAt: item.updatedAt
						});
					});
					data[tag] = next;
					update(tag, plan);
				}
				return data;
			},
			{ skipWrite: () => to === 'file' }
		);
		return changed;
	}

	/**
	 * Run a change to a tag's tasks (`stored`, as read from tasks.json under
	 * its lock). In mode 'github' the change sees the cache laid over them,
	 * its progress goes to progress.json under that file's lock, and only
	 * its plan reaches tasks.json.
	 * @returns The tasks for tasks.json; null to leave the file untouched
	 */
	async write(
		tag: string,
		stored: Task[],
		change: (tasks: Task[]) => Promise<Task[] | null>
	): Promise<Task[] | null> {
		if (this.mode === 'file') return change(stored);
		let tasks: Task[] | null = null;
		let unchanged = false;
		await this.fileOps.modifyJson(
			this.filePath,
			async (raw: unknown) => {
				const data = toProgressData(raw);
				const before = overlayProgress(stored, data[tag]);
				// A copy: a change may edit its tasks in place
				const after = await change(structuredClone(before));
				unchanged = !after;
				if (!after) return raw;
				const split = splitProgress(stored, before, after, data[tag]);
				data[tag] = split.entries;
				tasks = split.tasks;
				return data;
			},
			{ skipWrite: () => unchanged }
		);
		return tasks;
	}

	/**
	 * Follow a tag change made in tasks.json, under its lock: `to` gets
	 * `from`'s entries (moved, or copied without links and claims, which
	 * belong to the original) or none, and a rename or delete drops `from`'s
	 */
	async retag(
		from: string | undefined,
		to: string | undefined,
		op: 'move' | 'copy'
	): Promise<void> {
		if (this.mode === 'file') return;
		await this.fileOps.modifyJson(this.filePath, (raw: unknown) => {
			const data = toProgressData(raw);
			const entries =
				from !== undefined && Object.hasOwn(data, from)
					? data[from]
					: undefined;
			if (from !== undefined && op === 'move') delete data[from];
			if (to === undefined) return data;
			if (!entries) delete data[to];
			else data[to] = op === 'move' ? entries : copyEntries(entries);
			return data;
		});
	}

	/**
	 * Run a change over every tag (mutateTags) under progress.json's lock,
	 * taken after tasks.json's. `progress` is undefined in mode 'file'; else
	 * its overlay gives a tag's tasks as this clone sees them, and its split
	 * turns a changed tag's tasks into those for tasks.json, moving their
	 * progress to the cache. A task moved between tags takes its progress along.
	 */
	async writeTags<R>(
		change: (progress?: TagsProgress) => Promise<R>
	): Promise<R> {
		if (this.mode === 'file') return change();
		let result!: R;
		let split = false;
		await this.fileOps.modifyJson(
			this.filePath,
			async (raw: unknown) => {
				const data = toProgressData(raw);
				const stored = new Map<string, Task[]>();
				const before = new Map<string, Task[]>();
				result = await change({
					overlay: (tag, tasks) => {
						stored.set(tag, structuredClone(tasks));
						const view = overlayProgress(structuredClone(tasks), data[tag]);
						before.set(tag, structuredClone(view));
						return view;
					},
					split: (tag, tasks) => {
						split = true;
						const frozen = stored.get(tag) ?? [];
						const out = splitProgress(
							frozen,
							before.get(tag) ?? [],
							tasks,
							data[tag]
						);
						data[tag] = out.entries;
						return out.tasks ?? frozen;
					}
				});
				return data;
			},
			{ skipWrite: () => !split }
		);
		return result;
	}
}

/** A tag's entries for its copy: progress kept, links and claims left out */
function copyEntries(
	entries: Record<string, ProgressRecord>
): Record<string, ProgressRecord> {
	const out: Record<string, ProgressRecord> = Object.create(null);
	for (const [key, { metadata: _, ...entry }] of Object.entries(entries)) {
		out[key] = { ...entry, pending: true };
	}
	return out;
}
