/**
 * @fileoverview What GitHubDomain is given: the tracker and the `github.*`
 * settings, read when a sync needs them
 */

import type { ProgressMode } from '../storage/adapters/file-storage/progress-cache.js';
import type { IssueTracker } from './adapters/issue-tracker.interface.js';

export interface GitHubDomainOptions {
	/** The tracker tasks sync with; defaults to the one `getTracker` or the `origin` remote names */
	tracker?: IssueTracker;
	/** `issues.tracker` from config.json; without it `jira` or the `origin` remote decides */
	getTracker?: () => unknown;
	/** The `jira` section of config.json: the site, project and statuses */
	getJira?: () => unknown;
	/** Tag pushed when a push names none; without it every tag is pushed */
	getActiveTag?: () => string;
	/** Milestone title per tag that push puts new issues in (`github.milestones`) */
	getMilestones?: () => ReadonlyMap<string, string>;
	/** Issue type name per tag that push sets on new issues (`github.issueTypes`) */
	getIssueTypes?: () => ReadonlyMap<string, string>;
	/** `github.labelPrefix`; without it labels start with `taskgraph` */
	getLabelPrefix?: () => string;
	/** `github.project` from config.json: the board push keeps in step (#1191) */
	getProject?: () => unknown;
	/** `github.progress`: 'github' writes status changes through (#1228) */
	getProgressMode?: () => ProgressMode;
	sleep?: (ms: number) => Promise<void>;
	now?: () => Date;
}
