/**
 * @fileoverview GitHub module public exports
 */

export { GitHubDomain } from './github-domain.js';
export type { GitHubDomainOptions } from './github-domain-options.js';
export type { ProgressSyncResult } from './github-progress.js';
export type { ProgressSwitchResult } from './progress-switch.js';
export type {
	IssueClient,
	IssueTracker
} from './adapters/issue-tracker.interface.js';
export { GitHubTracker } from './adapters/github-tracker.js';
export { GitLabTracker } from './adapters/gitlab-tracker.js';
export { GlabCliClient } from './adapters/glab-cli-client.js';
export { GhCliClient } from './adapters/gh-cli-client.js';
export { issueRef, renderIssue } from './services/issue-renderer.js';
export { issueLikeWords } from './services/issue-mixup.js';
export { planSync } from './services/sync-planner.js';
export type * from './types.js';
