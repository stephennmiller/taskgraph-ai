/**
 * @fileoverview `taskgraph format` (#1225): save every tag of tasks.json
 * unchanged, so the file takes the layout the next save would give it, and
 * a layout change can be committed on its own
 */

import fs from 'node:fs';
import {
	ERROR_CODES,
	errorWithHint
} from '../../../../common/errors/taskgraph-error.js';
import type { MutateTags } from '../../../../common/interfaces/storage.interface.js';
import { FileOperations } from './file-operations.js';
import { FileStorage } from './file-storage.js';
import { FormatHandler } from './format-handler.js';
import { PathResolver } from './path-resolver.js';
import { mutateTagsIn } from './tag-update.js';

const everyTag: MutateTags<void> = (tags) => ({
	changed: [...tags.keys()],
	result: undefined
});

/**
 * Save every tag of the project's tasks.json unchanged, through the same
 * write as any other save. With `check`, write nothing.
 * @returns The file's path and whether saving changes (or changed) it
 * @throws NOT_FOUND when there is no tasks.json
 */
export async function formatTasksFile(
	projectRoot: string,
	check = false
): Promise<{ path: string; changed: boolean }> {
	const filePath = new PathResolver(projectRoot).getTasksPath();
	let raw: string;
	try {
		raw = await fs.promises.readFile(filePath, 'utf-8');
	} catch (error: any) {
		if (error.code !== 'ENOENT') throw error;
		throw errorWithHint(
			ERROR_CODES.NOT_FOUND,
			`There is no tasks file at ${filePath}`,
			'Run `taskgraph init` to set up TaskGraph here'
		);
	}
	const { data } = await mutateTagsIn(
		new FormatHandler(),
		await new FileOperations().readJson(filePath),
		everyTag
	);
	const changed = JSON.stringify(data, null, 2) !== raw;
	if (changed && !check)
		await new FileStorage(projectRoot).mutateTags(everyTag);
	return { path: filePath, changed };
}
