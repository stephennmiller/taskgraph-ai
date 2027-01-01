/**
 * @fileoverview Task and tag counts for a tasks.json file
 */

import type { StorageStats } from '../../../../common/interfaces/storage.interface.js';
import type { FileOperations } from './file-operations.js';
import type { FormatHandler } from './format-handler.js';

/** Count the tasks in each tag; a missing file counts as none */
export async function readStorageStats(
	filePath: string,
	fileOps: FileOperations,
	formatHandler: FormatHandler
): Promise<StorageStats> {
	try {
		const stats = await fileOps.getStats(filePath);
		const data = await fileOps.readJson(filePath);
		const tags = formatHandler.extractTags(data);

		let totalTasks = 0;
		const tagStats = tags.map((tag) => {
			const tasks = formatHandler.extractTasks(data, tag);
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
