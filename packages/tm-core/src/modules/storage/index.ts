/**
 * @fileoverview Storage layer for the tm-core package
 * This file exports all storage-related classes and interfaces
 */

// Export storage implementations
export {
	FileStorage,
	formatTasksFile
} from './adapters/file-storage/index.js';
