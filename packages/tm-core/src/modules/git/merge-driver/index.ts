/**
 * @fileoverview The Git merge driver for tasks.json (#210) and archive.json
 */

export {
	type MergeConflict,
	type MergeRenumbered,
	type TasksMergeResult,
	mergeTasksJson
} from './merge-tasks-json.js';
export { takeMergeDriverOffer } from './merge-driver-offer.js';
export { mergeArchiveJson } from './merge-archive-json.js';
export {
	MERGE_DRIVER_ATTRIBUTES,
	MERGE_DRIVER_NAME,
	type MergeDriverCommandOptions,
	type MergeDriverFiles,
	type MergeDriverInstallResult,
	type MergeDriverOutcome,
	MERGE_DRIVER_FALLBACK,
	NotAGitRepositoryError,
	installMergeDriver,
	isInsideGitWorkTree,
	findOnPath,
	mergeDriverCommand,
	runTasksMergeDriver
} from './merge-driver-files.js';
