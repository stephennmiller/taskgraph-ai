/**
 * @fileoverview The `jira` section of config.json, and the sign-in from the
 * environment. The token is only ever read here and sent to the site
 */

import { TASK_STATUSES } from '../../../common/constants/index.js';
import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';
import type { TaskStatus } from '../../../common/types/index.js';

export interface JiraConfig {
	/** The site's host, such as `acme.atlassian.net` */
	host: string;
	/** Project key, such as `PROJ` */
	project: string;
	/** Jira status name per task status, for the ones config names */
	statuses: ReadonlyMap<TaskStatus, string>;
}

export const JIRA_SIGN_IN_HINT =
	'Set JIRA_EMAIL and JIRA_API_TOKEN in your environment. Create a token at https://id.atlassian.com/manage-profile/security/api-tokens';

const PROJECT_KEY = /^[A-Z][A-Z0-9_]*$/;

const invalid = (what: string, hint: string) =>
	errorWithHint(
		ERROR_CODES.INVALID_CONFIGURATION,
		`${what} in .taskgraph/config.json`,
		hint
	);

/** @throws INVALID_INPUT unless `key` is a Jira project key */
export function assertProjectKey(key: string): void {
	if (PROJECT_KEY.test(key)) return;
	throw errorWithHint(
		ERROR_CODES.INVALID_INPUT,
		`${JSON.stringify(key)} is not a Jira project key`,
		'Use the key in front of its issue numbers: `PROJ` for PROJ-12'
	);
}

/**
 * The host of a Jira Cloud site. config.json is shared and the token is sent
 * to this host, so only Atlassian's own domain over https will do: a cloned
 * project can't send the token anywhere else
 */
function siteHost(site: unknown): string {
	const hint = 'Set jira.site to "https://<your-site>.atlassian.net"';
	if (typeof site !== 'string' || !site) {
		throw invalid('jira.site is not set', hint);
	}
	const url = URL.parse(site.includes('://') ? site : `https://${site}`);
	if (
		url?.protocol !== 'https:' ||
		url.port ||
		url.username ||
		url.password ||
		!/^[a-z0-9-]+\.atlassian\.net$/.test(url.hostname)
	) {
		throw invalid(
			`jira.site is ${JSON.stringify(site)}, not an https Jira Cloud site,`,
			hint
		);
	}
	return url.hostname;
}

function statusNames(value: unknown): Map<TaskStatus, string> {
	const names = new Map<TaskStatus, string>();
	if (value === undefined) return names;
	const hint =
		'Use a task status and the name of a Jira status, such as "review": "In Review"';
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw invalid('jira.statuses is not an object', hint);
	}
	for (const [status, name] of Object.entries(value)) {
		if (!TASK_STATUSES.includes(status as TaskStatus)) {
			throw invalid(
				`jira.statuses has ${JSON.stringify(status)}, which is not a task status,`,
				`Use ${TASK_STATUSES.join(', ')}`
			);
		}
		if (typeof name !== 'string' || !name.trim()) {
			throw invalid(`jira.statuses.${status} is not a status name`, hint);
		}
		names.set(status as TaskStatus, name.trim());
	}
	return names;
}

/** @throws INVALID_CONFIGURATION, with a hint, when a setting is missing or wrong */
export function readJiraConfig(jira: unknown): JiraConfig {
	const { site, project, statuses } = (
		jira && typeof jira === 'object' ? jira : {}
	) as { site?: unknown; project?: unknown; statuses?: unknown };
	const host = siteHost(site);
	if (typeof project !== 'string' || !PROJECT_KEY.test(project)) {
		throw invalid(
			project === undefined
				? 'jira.project is not set'
				: `jira.project is ${JSON.stringify(project)}, not a project key,`,
			'Set it to the key in front of its issue numbers: "PROJ" for PROJ-12'
		);
	}
	return { host, project, statuses: statusNames(statuses) };
}

/**
 * The Authorization header, from JIRA_EMAIL and JIRA_API_TOKEN
 * @throws MISSING_CONFIGURATION naming the variables that aren't set
 */
export function jiraAuthorization(env: NodeJS.ProcessEnv): string {
	const email = env.JIRA_EMAIL?.trim();
	const token = env.JIRA_API_TOKEN?.trim();
	if (email && token) {
		return `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
	}
	const missing = [!email && 'JIRA_EMAIL', !token && 'JIRA_API_TOKEN'].filter(
		Boolean
	);
	throw errorWithHint(
		ERROR_CODES.MISSING_CONFIGURATION,
		`Not signed in to Jira: ${missing.join(' and ')} not set`,
		JIRA_SIGN_IN_HINT
	);
}
