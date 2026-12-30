/**
 * @fileoverview Three-way merge of tasks.json for the Git merge driver.
 *
 * Two branches that both add a task both call it the next free ID, so a plain
 * text merge of tasks.json conflicts (or, worse, silently interleaves two
 * tasks). This merges the file as data instead, tag by tag:
 *
 * - Changes either branch made to existing tasks are kept. A field changed
 *   only on one side takes that side's value.
 * - New tasks (and new subtasks of an existing task) that both branches gave
 *   the same ID are kept twice: the incoming branch's item (`theirs`) gets
 *   the next free ID and is reported in `renumbered`. Every reference to it
 *   on the incoming side follows: dependencies of tasks and subtasks (in the
 *   form each was stored: a number, a string, or a sibling number),
 *   `metadata.dependencySources` and `metadata.taskLinks` keys and a
 *   subtask's `parentId`.
 * - An incoming new task under an archived ID (options.archive), or under
 *   one the current branch used and removed since the base (its tag's
 *   `metadata.highestId`), gets the next ID above every ID either used. A
 *   task the incoming branch restored from the archive (same `createdAt`
 *   and title) keeps its ID. The mirror case, a new task of the current
 *   branch under an ID the incoming branch used and removed, moves the
 *   current branch's task the same way, reported with `side: 'ours'` (#1254).
 * - A parent whose subtasks both branches changed takes the status the
 *   merged subtasks give it, and a dependency one branch added on a task the
 *   other removed is dropped and reported in `droppedDependencies`
 *   (merge-settle.ts).
 * - archive.json merges the same way (`renumber: false`), except that IDs
 *   never move: the same ID on both sides is one task, merged field by field.
 * - The same field changed to different values on both sides is a conflict.
 *   The current branch's value (`ours`) is written, and the conflict is
 *   reported with the incoming value, so the caller can exit non-zero and
 *   git marks the file as conflicted. Nothing is dropped: the incoming value
 *   is in the report and in git's index (`git show :3:<path>`).
 *   Exceptions that merge cleanly: timestamps (`updatedAt`, `updated`,
 *   `lastModified`) take the later one, `created`/`createdAt`/`archivedAt`
 *   the earlier, `schemaVersion` and `highestId` (a tag's or the archive's)
 *   the higher one, lists of plain values (dependencies, tags) take both
 *   sides' additions and removals, `details` keeps both sides' notes and
 *   appended text (merge-details.ts), and a tag's `taskCount`/
 *   `completedCount` are recounted. Who claimed a task (claim.ts) merges as
 *   one value: the later claim, or none when either side gave the task up.
 * - A task removed on one side and changed on the other is kept, as a
 *   conflict. Removed on one side and untouched on the other, it goes.
 *
 * The function is pure: parsed JSON in, merged JSON out (a parent it settles
 * gets the current time as `updatedAt`). See
 * `merge-driver-files.ts` for the file I/O git's driver protocol needs.
 */

import { archivedTasksById } from '../../tasks/utils/archive.js';
import { CLAIM_KEYS, withoutClaim } from '../../tasks/utils/claim.js';
import { normalizeTaskStatuses } from '../../tasks/utils/legacy-status.js';
import {
	type ParentDoneGuard,
	parentDoneGate
} from '../../tasks/utils/parent-status.js';
import { mergeDetails } from './merge-details.js';
import {
	byKey,
	type Item,
	isItemList,
	isObject,
	isPrimitiveList,
	type Json,
	keyOf,
	own,
	put,
	same
} from './merge-json-utils.js';
import { type MergeRenumbered, renumberNewTasks } from './merge-renumber.js';
import {
	type MergeDroppedDependency,
	settleMergedTag
} from './merge-settle.js';

export type { MergeRenumbered };

/** A change the merge couldn't combine; the current branch's side was kept */
export interface MergeConflict {
	tag: string;
	/** Task or subtask ID; absent for the tag itself or its metadata */
	id?: string;
	/**
	 * Dotted path of the field inside the task (`status`, `metadata.owner`),
	 * or `''` when the whole task or tag was removed on one side
	 */
	field: string;
	/**
	 * `changed-both`: both sides set different values.
	 * `removed-ours` / `removed-theirs`: that side removed the task (or tag)
	 * and the other changed it, so it was kept.
	 * `archived-theirs`: the incoming branch archived a task under an ID this
	 * branch's tasks.json gives a different live task (`ours`); both are kept.
	 */
	kind: 'changed-both' | 'removed-ours' | 'removed-theirs' | 'archived-theirs';
	ours: unknown;
	theirs: unknown;
}

export interface TasksMergeResult {
	/** The merged tasks.json content, ready to serialize */
	merged: unknown;
	renumbered: MergeRenumbered[];
	conflicts: MergeConflict[];
	/** Dependencies on a task the other branch removed, taken out */
	droppedDependencies: MergeDroppedDependency[];
}

/** Timestamps where both sides moving forward is not a conflict: later wins */
const LATEST_FIELDS = new Set(['updatedAt', 'updated', 'lastModified']);
/** Creation times two writers both filled in: earlier wins */
const EARLIEST_FIELDS = new Set(['createdAt', 'created', 'archivedAt']);
/** Numbers that only grow: higher wins */
const HIGHEST_FIELDS = new Set(['schemaVersion', 'highestId']);
/** Tag metadata counts that are recomputed from the merged tasks */
const DERIVED_COUNT_FIELDS = new Set(['taskCount', 'completedCount']);
/** The tag a legacy `{ "tasks": [...] }` file is read as */
const LEGACY_TAG = 'master';

interface Context {
	tag: string;
	renumbered: MergeRenumbered[];
	conflicts: MergeConflict[];
	droppedDependencies: MergeDroppedDependency[];
	guardDone: ParentDoneGuard;
	archived: ReturnType<typeof archivedTasksById>;
	/** false for archive.json: an archived task keeps its ID */
	renumber: boolean;
}

export interface MergeTasksOptions {
	/** The parsed archive.json, whose IDs stay reserved */
	archive?: unknown;
	/** false keeps every ID, for archive.json (see mergeArchiveJson) */
	renumber?: boolean;
	/**
	 * The project's Definition of Done: a parent whose merged subtasks are
	 * all finished goes to done only past its own checklist, as on any write
	 */
	definitionOfDone?: string[];
}

/**
 * Merge three versions of tasks.json.
 *
 * @param base - The common ancestor (`%O`); `undefined` or `{}` when the
 *   file didn't exist there
 * @param ours - The current branch (`%A`)
 * @param theirs - The branch being merged in (`%B`)
 */
export function mergeTasksJson(
	base: unknown,
	ours: unknown,
	theirs: unknown,
	options: MergeTasksOptions = {}
): TasksMergeResult {
	const renumbered: MergeRenumbered[] = [];
	const conflicts: MergeConflict[] = [];
	const droppedDependencies: MergeDroppedDependency[] = [];
	const guardDone = parentDoneGate(options.definitionOfDone ?? []);

	const b = asTagged(base);
	const o = asTagged(ours);
	const t = asTagged(theirs);

	const merged: Json = {};
	const tags = [...new Set([...Object.keys(o.tags), ...Object.keys(t.tags)])];
	for (const tag of tags) {
		const archived = archivedTasksById(options.archive, tag);
		const ctx: Context = {
			tag,
			renumbered,
			conflicts,
			droppedDependencies,
			guardDone,
			archived,
			renumber: options.renumber ?? true
		};
		const value = mergeTag(
			own(b.tags, tag),
			own(o.tags, tag),
			own(t.tags, tag),
			ctx
		);
		if (value !== undefined) put(merged, tag, value);
	}

	// Write the legacy shape only when neither side had moved on from it
	const legacy = o.legacy && (t.legacy || Object.keys(t.tags).length === 0);
	if (legacy && Object.keys(merged).length === 1 && own(merged, LEGACY_TAG)) {
		return {
			merged: own(merged, LEGACY_TAG),
			renumbered,
			conflicts,
			droppedDependencies
		};
	}
	return { merged, renumbered, conflicts, droppedDependencies };
}

/**
 * Read a file's content as tags; a legacy file is one `master` tag. Older
 * statuses read as current ones, so a side that only rewrote them on save
 * didn't change them.
 */
function asTagged(doc: unknown): { tags: Json; legacy: boolean } {
	if (!isObject(doc)) return { tags: {}, legacy: false };
	const legacy = Array.isArray(own(doc, 'tasks'));
	const tags: Json = {};
	const entries = legacy ? [[LEGACY_TAG, doc]] : Object.entries(doc);
	for (const [tag, value] of entries as [string, unknown][]) {
		const tasks = isObject(value) && own(value, 'tasks');
		put(
			tags,
			tag,
			Array.isArray(tasks)
				? { ...(value as Json), tasks: normalizeTaskStatuses(tasks) }
				: value
		);
	}
	return { tags, legacy };
}

function mergeTag(
	base: unknown,
	ours: unknown,
	theirs: unknown,
	ctx: Context
): unknown {
	if (ours === undefined && theirs === undefined) return undefined;
	if (base !== undefined && (ours === undefined || theirs === undefined)) {
		// One side removed the tag
		const kept = ours ?? theirs;
		if (same(base, kept)) return undefined;
		ctx.conflicts.push({
			tag: ctx.tag,
			field: '',
			kind: ours === undefined ? 'removed-ours' : 'removed-theirs',
			ours,
			theirs
		});
		return kept;
	}
	if (ours === undefined) return theirs;
	if (theirs === undefined) return ours;
	if (same(ours, theirs)) return ours;

	// Both sides have the tag; a tag both added merges against an empty one
	const baseTag = base ?? (isObject(ours) && isObject(theirs) ? {} : base);
	if (!isObject(baseTag) || !isObject(ours) || !isObject(theirs)) {
		return mergeField(baseTag, ours, theirs, '', undefined, ctx);
	}

	const { ours: current, theirs: incoming } = ctx.renumber
		? renumberNewTasks(baseTag, ours, theirs, ctx)
		: { ours, theirs };
	const merged = mergeObject(baseTag, current, incoming, '', undefined, ctx);
	// archive.json holds finished tasks: nothing to settle
	if (ctx.renumber) {
		ctx.droppedDependencies.push(
			...settleMergedTag(
				merged,
				current,
				incoming,
				ctx.tag,
				new Set(ctx.archived.tasks.keys()),
				ctx.guardDone
			)
		);
	}
	recount(merged);
	return merged;
}

/**
 * Merge one value.
 *
 * @param path - Dotted path of the field inside the current task, for reports
 * @param id - Full ID of the task or subtask the value belongs to
 */
function mergeField(
	base: unknown,
	ours: unknown,
	theirs: unknown,
	path: string,
	id: string | undefined,
	ctx: Context
): unknown {
	if (same(ours, theirs)) return ours;
	if (same(base, ours)) return theirs;
	if (same(base, theirs)) return ours;

	const field = path.split('.').pop() ?? '';

	if (typeof ours === 'string' && typeof theirs === 'string') {
		const later = Date.parse(theirs) > Date.parse(ours);
		if (LATEST_FIELDS.has(field)) return later ? theirs : ours;
		if (EARLIEST_FIELDS.has(field)) return later ? ours : theirs;
	}
	if (
		HIGHEST_FIELDS.has(field) &&
		typeof ours === 'number' &&
		typeof theirs === 'number'
	) {
		return Math.max(ours, theirs);
	}
	if (id === undefined && DERIVED_COUNT_FIELDS.has(field)) return ours;
	// Builds since #1209 drop the tag's lastModified: the side without it wins
	if (
		id === undefined &&
		field === 'lastModified' &&
		(ours === undefined || theirs === undefined)
	) {
		return undefined;
	}

	if (isObject(ours) && isObject(theirs)) {
		return mergeObject(isObject(base) ? base : {}, ours, theirs, path, id, ctx);
	}
	// Metadata that was only a claim goes when the task is given up
	if (
		id !== undefined &&
		path === 'metadata' &&
		(ours === undefined || theirs === undefined) &&
		isObject(ours ?? theirs)
	) {
		const merged = mergeObject(
			isObject(base) ? base : {},
			(ours ?? {}) as Json,
			(theirs ?? {}) as Json,
			path,
			id,
			ctx
		);
		return Object.keys(merged).length > 0 ? merged : undefined;
	}
	if (isItemList(ours) && isItemList(theirs)) {
		return mergeItems(isItemList(base) ? base : [], ours, theirs, id, ctx);
	}
	if (isPrimitiveList(ours) && isPrimitiveList(theirs)) {
		return mergePrimitiveList(isPrimitiveList(base) ? base : [], ours, theirs);
	}
	let result = ours;
	if (
		field === 'details' &&
		(base === undefined || typeof base === 'string') &&
		typeof ours === 'string' &&
		typeof theirs === 'string'
	) {
		const { merged, clash } = mergeDetails(base, ours, theirs);
		if (!clash) return merged;
		result = merged;
		// Only the text clashes: the notes of both sides are in `merged`
		({ ours, theirs } = clash);
	}

	ctx.conflicts.push({
		tag: ctx.tag,
		...(id !== undefined ? { id } : {}),
		field: path,
		kind: 'changed-both',
		ours,
		theirs
	});
	// A field ours removed and theirs changed keeps theirs' value
	return result === undefined ? theirs : result;
}

/**
 * Both sides' metadata with one claim, when both changed it: nobody can
 * choose between two session IDs, and mixed keys would name the wrong process
 */
function settleClaims(base: Json, ours: Json, theirs: Json): [Json, Json] {
	const claimOf = (metadata: Json): Json =>
		Object.fromEntries(
			CLAIM_KEYS.filter((key) => own(metadata, key) !== undefined).map(
				(key) => [key, own(metadata, key)]
			)
		);
	const [was, mine, other] = [base, ours, theirs].map(claimOf);
	if (same(mine, other) || same(was, mine) || same(was, other)) {
		return [ours, theirs];
	}
	const givenUp = !mine.claimedBy || !other.claimedBy;
	const later =
		Date.parse(String(other.claimedAt)) > Date.parse(String(mine.claimedAt));
	const claim = givenUp ? {} : later ? other : mine;
	return [
		{ ...withoutClaim(ours), ...claim },
		{ ...withoutClaim(theirs), ...claim }
	];
}

function mergeObject(
	base: Json,
	ours: Json,
	theirs: Json,
	path: string,
	id: string | undefined,
	ctx: Context
): Json {
	if (id !== undefined && path === 'metadata') {
		[ours, theirs] = settleClaims(base, ours, theirs);
	}
	const keys = [
		...new Set([
			...Object.keys(ours),
			...Object.keys(theirs),
			...Object.keys(base)
		])
	];
	const result: Json = {};
	for (const key of keys) {
		const value = mergeField(
			own(base, key),
			own(ours, key),
			own(theirs, key),
			path === '' ? key : `${path}.${key}`,
			id,
			ctx
		);
		if (value !== undefined) put(result, key, value);
	}
	return result;
}

/**
 * Merge a list of tasks (at a tag's `tasks`) or subtasks (inside a task),
 * item by item. The current branch's order comes first; items only the
 * incoming branch added follow, in ID order.
 */
function mergeItems(
	base: Item[],
	ours: Item[],
	theirs: Item[],
	parentId: string | undefined,
	ctx: Context
): Item[] {
	const baseById = byKey(base);
	const oursById = byKey(ours);
	const theirsById = byKey(theirs);
	const fullId = (key: string) =>
		parentId === undefined ? key : `${parentId}.${key}`;
	const result: Item[] = [];

	const removed = (key: string, kept: Item, side: 'ours' | 'theirs') => {
		if (same(baseById.get(key), kept)) return;
		ctx.conflicts.push({
			tag: ctx.tag,
			id: fullId(key),
			field: '',
			kind: side === 'ours' ? 'removed-ours' : 'removed-theirs',
			ours: side === 'ours' ? undefined : kept,
			theirs: side === 'theirs' ? undefined : kept
		});
		result.push(kept);
	};

	for (const item of ours) {
		const key = keyOf(item);
		const original = baseById.get(key);
		const incoming = theirsById.get(key);
		if (incoming === undefined) {
			if (original !== undefined) removed(key, item, 'theirs');
			else result.push(item);
			continue;
		}
		// Items are scoped by ID: a field path starts again inside each one.
		// Added on both sides: twins after renumbering, or a task both archived
		result.push(
			mergeObject(original ?? {}, item, incoming, '', fullId(key), ctx) as Item
		);
	}
	const added: Item[] = [];
	for (const item of theirs) {
		const key = keyOf(item);
		if (oursById.has(key)) continue;
		if (baseById.has(key)) removed(key, item, 'ours');
		else added.push(item);
	}
	// In ID order, so a renumbered item doesn't sit after its higher-ID siblings
	return [...result, ...added.sort(byNumericId)];
}

/** Numeric IDs ascending; anything else keeps its place (stable sort) */
function byNumericId(a: Item, b: Item): number {
	const x = Number(a.id);
	const y = Number(b.id);
	return Number.isFinite(x) && Number.isFinite(y) ? x - y : 0;
}

/**
 * Both sides' additions and removals; the current branch's order, then
 * values only the incoming branch added.
 */
function mergePrimitiveList(
	base: unknown[],
	ours: unknown[],
	theirs: unknown[]
): unknown[] {
	// Sets, not nested scans: a list from either branch can be any length
	const inBase = new Set(base);
	const inTheirs = new Set(theirs);
	const result = ours.filter(
		(value) => !(inBase.has(value) && !inTheirs.has(value))
	);
	const inResult = new Set(result);
	for (const value of theirs) {
		if (!inBase.has(value) && !inResult.has(value)) {
			result.push(value);
			inResult.add(value);
		}
	}
	return result;
}

/** Recount a tag's `taskCount`/`completedCount` when it stores them */
function recount(tag: Json): void {
	const tasks = own(tag, 'tasks');
	const metadata = own(tag, 'metadata');
	if (!Array.isArray(tasks) || !isObject(metadata)) return;
	const counted: Json = { ...metadata };
	if (typeof own(metadata, 'taskCount') === 'number') {
		counted.taskCount = tasks.length;
	}
	if (typeof own(metadata, 'completedCount') === 'number') {
		counted.completedCount = tasks.filter(
			(task) => isObject(task) && task.status === 'done'
		).length;
	}
	put(tag, 'metadata', counted);
}
