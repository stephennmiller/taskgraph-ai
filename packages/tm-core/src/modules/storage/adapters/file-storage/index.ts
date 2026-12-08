/**
 * @fileoverview Exports for file storage components
 */

export {
	CURRENT_SCHEMA_VERSION,
	getSchemaVersion
} from './schema-version.js';

// Main FileStorage class - primary export
export { FileStorage } from './file-storage.js';
export { formatTasksFile } from './format-tasks-file.js';
