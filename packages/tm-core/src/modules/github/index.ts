/**
 * @fileoverview GitHub module public exports
 */

export { GitHubDomain, type GitHubDomainOptions } from './github-domain.js';
export type { ProgressSyncResult } from './github-progress.js';
export type { ProgressSwitchResult } from './progress-switch.js';
export type {
	IssueClient,
	IssueTracker
} from './adapters/issue-tracker.interface.js';
export { GitHubTracker } from './adapters/github-tracker.js';
export { GhCliClient } from './adapters/gh-cli-client.js';
export { renderIssue } from './services/issue-renderer.js';
export { planSync } from './services/sync-planner.js';
export type * from './types.js';
