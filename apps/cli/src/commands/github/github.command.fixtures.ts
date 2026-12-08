/**
 * @fileoverview Push plan and result fixtures for the GithubCommand specs
 */

import type { PushPlan, PushResult } from '@tm/core';

export const PLAN: PushPlan = {
	repo: 'acme/app',
	steps: [
		{ action: 'create', tag: 'master', taskId: '1', title: 'First' },
		{
			action: 'update',
			tag: 'master',
			taskId: '2',
			title: 'Second',
			issueNumber: 7,
			reason: 'content changed'
		},
		{ action: 'skip', tag: 'master', taskId: '3', title: 'Third' }
	],
	orphans: [{ issueNumber: 9, url: 'u', title: 'Gone' }]
};

export const RESULT = (overrides: Partial<PushResult> = {}): PushResult => ({
	dryRun: false,
	plan: PLAN,
	created: 1,
	updated: 1,
	skipped: 1,
	closed: 0,
	blockedByAdded: 0,
	blockedByRemoved: 0,
	orphans: PLAN.orphans,
	warnings: [],
	...overrides
});
