/**
 * @fileoverview The one-time offer to set up the merge driver. `.gitattributes`
 * is committed but the driver's command is in `.git/config`, so a fresh clone
 * lacks it and merges tasks.json line by line until someone finds out.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
	TASKGRAPH_STATE_FILE,
	TASKGRAPH_TASKS_FILE
} from '../../../common/constants/paths.js';
import { parseJson } from '../../../common/utils/parse-json.js';
import { resolveProjectRoot } from '../../../common/utils/project-root-finder.js';
import { FileOperations } from '../../storage/adapters/file-storage/file-operations.js';
import {
	MERGE_DRIVER_NAME,
	missingMergeDrivers
} from './merge-driver-files.js';

/**
 * Whether to offer the merge driver: the command that just ran wrote
 * tasks.json, and this clone lacks the driver its `.gitattributes` names.
 * Looked at once per clone (`mergeDriverChecked` in state.json), so later
 * writes don't run git. Never throws: the command's own work is done.
 *
 * @param since - When the command started, in ms; an older tasks.json wasn't written by it
 * @param projectRoot - Defaults to TASKGRAPH_PROJECT_ROOT, else the root found from the working directory
 */
export async function takeMergeDriverOffer(
	since: number,
	projectRoot?: string
): Promise<boolean> {
	try {
		const root = resolveProjectRoot(projectRoot);
		const { mtimeMs } = fs.statSync(path.join(root, TASKGRAPH_TASKS_FILE));
		if (mtimeMs < since) return false;
		const attributes = fs.readFileSync(
			path.join(root, '.gitattributes'),
			'utf8'
		);
		if (!attributes.includes(`merge=${MERGE_DRIVER_NAME}`)) return false;
		const statePath = path.join(root, TASKGRAPH_STATE_FILE);
		if (fs.existsSync(statePath)) {
			const state = parseJson(fs.readFileSync(statePath, 'utf8'));
			if (state?.mergeDriverChecked === true) return false;
		}
		const missing = missingMergeDrivers(root);
		if (missing === null) return false;
		// Recorded first: an offer that can't be would come back on every write
		await new FileOperations().modifyJson(
			statePath,
			(state: Record<string, unknown>) => ({
				...state,
				mergeDriverChecked: true
			})
		);
		return missing.length > 0;
	} catch {
		return false;
	}
}
