/**
 * @fileoverview Watch tasks.json for changes, for FileStorage.watch
 */

import fs from 'node:fs';
import {
	ERROR_CODES,
	TaskGraphError
} from '../../../../common/errors/taskgraph-error.js';
import type {
	WatchEvent,
	WatchOptions,
	WatchSubscription
} from '../../../../common/interfaces/storage.interface.js';
import type { FileOperations } from './file-operations.js';

/** fs.watch on tasks.json, debounced */
export async function watchTasksFile(
	tasksPath: string,
	fileOps: FileOperations,
	callback: (event: WatchEvent) => void,
	options?: WatchOptions
): Promise<WatchSubscription> {
	const debounceMs = options?.debounceMs ?? 100;

	// Ensure file exists before watching
	const fileExists = await fileOps.exists(tasksPath);
	if (!fileExists) {
		throw new TaskGraphError(
			'Tasks file not found. Initialize the project first.',
			ERROR_CODES.NOT_FOUND,
			{ path: tasksPath }
		);
	}

	let debounceTimer: NodeJS.Timeout | undefined;
	let closed = false;

	const watcher = fs.watch(tasksPath, (eventType, filename) => {
		if (closed) return;
		if (filename && eventType === 'change') {
			if (debounceTimer) {
				clearTimeout(debounceTimer);
			}
			debounceTimer = setTimeout(() => {
				if (!closed) {
					callback({
						type: 'change',
						timestamp: new Date()
					});
				}
			}, debounceMs);
		}
	});

	watcher.on('error', (error) => {
		if (!closed) {
			callback({
				type: 'error',
				timestamp: new Date(),
				error
			});
		}
	});

	return {
		unsubscribe: () => {
			closed = true;
			if (debounceTimer) {
				clearTimeout(debounceTimer);
			}
			watcher.close();
		}
	};
}
