/**
 * @fileoverview CLI utilities main export
 * General-purpose utilities (non-UI)
 *
 * Note: UI-related utilities have been moved to src/ui/
 * For backward compatibility, use src/utils/ui.ts which re-exports from src/ui/
 */

// Old command names (`add-dependency` and the like)
export { noticeOldAlias } from './alias-notice.js';

// Error handling utilities
export {
	aiErrorHint,
	describeError,
	displayError,
	describeCommanderError,
	formatErrorMessage,
	isDebugMode,
	printError,
	type ErrorMessage
} from './error-handler.js';

// `--from-branch` git check failures
export { fromBranchError } from './from-branch-error.js';

// Versioned JSON output
export {
	formatJson,
	jsonOption,
	printJson,
	wantsJsonOutput
} from './json-output.js';

// Options most commands take
export { projectOption, tagOption } from './shared-options.js';

// Auto-update utilities
export {
	checkForUpdate,
	performAutoUpdate,
	displayUpgradeNotification,
	restartWithNewVersion
} from './auto-update/index.js';

// Display helpers (command-specific helpers)
export { displayCommandHeader } from './display-helpers.js';
