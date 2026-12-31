/**
 * @fileoverview The `jira` check of `taskgraph doctor`: whether the Jira
 * project config.json names can be signed in to and opened
 */

import {
	ERROR_CODES,
	type TaskGraphError
} from '../../common/errors/taskgraph-error.js';
import { ConfigManager } from '../config/managers/config-manager.js';
import type { JiraClientOptions } from '../github/adapters/jira-client.js';
import { JiraTracker } from '../github/adapters/jira-tracker.js';
import { labelPrefixFrom } from '../github/services/issue-renderer.js';
import type { DoctorCheck, DoctorProblem } from './doctor.js';

const PROBLEMS: Record<string, DoctorProblem> = {
	[ERROR_CODES.INVALID_CONFIGURATION]: 'invalid',
	[ERROR_CODES.MISSING_CONFIGURATION]: 'signed-out',
	[ERROR_CODES.AUTHENTICATION_ERROR]: 'signed-out'
};

/** The one check, or none for a project that doesn't use Jira */
export async function checkJira(
	root: string,
	overrides: Partial<JiraClientOptions> = {}
): Promise<DoctorCheck[]> {
	let config: ConfigManager;
	try {
		config = await ConfigManager.create(root);
	} catch {
		// A config.json that doesn't parse: `data-files` reports it
		return [];
	}
	if (!config.usesJira()) return [];
	const { jira, github } = config.getConfig() as {
		jira?: unknown;
		github?: unknown;
	};
	try {
		const labels = labelPrefixFrom(github);
		const detail = await new JiraTracker(jira, labels, overrides).check();
		return [{ name: 'jira', status: 'pass', detail }];
	} catch (error) {
		const { message, code, hint } = error as TaskGraphError & { hint?: string };
		return [
			{
				name: 'jira',
				status: 'fail',
				problem: PROBLEMS[code] ?? 'unreachable',
				reason: { message, ...(hint && { fix: hint }) }
			}
		];
	}
}
