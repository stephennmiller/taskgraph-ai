/**
 * @fileoverview The tasks a push or pull leaves out. It doesn't sync them,
 * but the issues they link to are still theirs (#1285)
 */

import path from 'node:path';
import { TASKGRAPH_TASKS_FILE } from '../../../common/constants/paths.js';
import {
	archivePathFor,
	archiveTag,
	readArchiveSync
} from '../../tasks/utils/archive.js';
import type { SyncTask } from '../types.js';

/**
 * Every tag's archived tasks, and the live tasks of the tags other than `tag`
 * @param tag The one tag synced; undefined when all are
 */
export async function tasksOutside(
	projectRoot: string,
	tag: string | undefined,
	host: { loadTasks(): Promise<SyncTask[]> }
): Promise<SyncTask[]> {
	const archive = readArchiveSync(
		archivePathFor(path.join(projectRoot, TASKGRAPH_TASKS_FILE))
	);
	const archived = Object.keys(archive).flatMap((name) =>
		archiveTag(archive, name).tasks.map((task) => ({ tag: name, task }))
	);
	if (!tag) return archived;
	const live = (await host.loadTasks()).filter((t) => t.tag !== tag);
	return [...live, ...archived];
}
