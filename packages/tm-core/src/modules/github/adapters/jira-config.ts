/**
 * @fileoverview The `jira` section of config.json, and the sign-in from the
 * environment. The token is only ever read here and sent to the site
 */

import {
	TASK_PRIORITIES,
	TASK_STATUSES
} from '../../../common/constants/index.js';
import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';
import type { TaskPriority, TaskStatus } from '../../../common/types/index.js';

export interface JiraConfig {
	/** The site's host, such as `acme.atlassian.net` */
	host: string;
	/** Project key, such as `PROJ` */
	project: string;
	/** Jira status name per task status, for the ones config names */
	statuses: ReadonlyMap<TaskStatus, string>;
	/** Jira priority name per task priority, for the ones config names */
	priorities: ReadonlyMap<TaskPriority, string>;
	/** Fixed values for new issues by field ID, as Jira's API takes them */
	fields: Readonly<Record<string, unknown>>;
}

/** Whether config.json picks Jira: a `jira` section does, unless `issues.tracker` names another */
export const picksJira = (choice: unknown, jira: unknown): boolean =>
	choice === 'jira' || (choice === undefined && jira !== undefined);

/** The fields push writes on every new issue, so config can't fix them */
export const PUSHED_FIELDS = [
	'project',
	'issuetype',
	'summary',
	'description',
	'labels'
];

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

const isObject = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** `jira.statuses` and `jira.priorities`: Jira's name for each of a task's values */
function namesFor<T extends string>(
	setting: 'statuses' | 'priorities',
	what: 'status' | 'priority',
	allowed: readonly T[],
	value: unknown
): Map<T, string> {
	const names = new Map<T, string>();
	if (value === undefined) return names;
	const hint = `Use a task ${what} and the name of a Jira ${what}, such as ${
		what === 'status' ? '"review": "In Review"' : '"critical": "Highest"'
	}`;
	if (!isObject(value)) {
		throw invalid(`jira.${setting} is not an object`, hint);
	}
	for (const [key, name] of Object.entries(value)) {
		if (!allowed.includes(key as T)) {
			throw invalid(
				`jira.${setting} has ${JSON.stringify(key)}, which is not a task ${what},`,
				`Use ${allowed.join(', ')}`
			);
		}
		if (typeof name !== 'string' || !name.trim()) {
			throw invalid(`jira.${setting}.${key} is not a ${what} name`, hint);
		}
		names.set(key as T, name.trim());
	}
	return names;
}

function fixedFields(value: unknown): Record<string, unknown> {
	if (value === undefined) return {};
	if (!isObject(value)) {
		throw invalid(
			'jira.fields is not an object',
			'Use field IDs and values, such as "customfield_10030": { "value": "Web" }'
		);
	}
	const pushed = PUSHED_FIELDS.find((field) => field in value);
	if (pushed) {
		throw invalid(
			`jira.fields has ${JSON.stringify(pushed)}, which push writes itself,`,
			'Remove it'
		);
	}
	return value;
}

/** @throws INVALID_CONFIGURATION, with a hint, when a setting is missing or wrong */
export function readJiraConfig(jira: unknown): JiraConfig {
	const { site, project, statuses, priorities, fields } = isObject(jira)
		? jira
		: {};
	const host = siteHost(site);
	if (typeof project !== 'string' || !PROJECT_KEY.test(project)) {
		throw invalid(
			project === undefined
				? 'jira.project is not set'
				: `jira.project is ${JSON.stringify(project)}, not a project key,`,
			'Set it to the key in front of its issue numbers: "PROJ" for PROJ-12'
		);
	}
	return {
		host,
		project,
		statuses: namesFor('statuses', 'status', TASK_STATUSES, statuses),
		priorities: namesFor('priorities', 'priority', TASK_PRIORITIES, priorities),
		fields: fixedFields(fields)
	};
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
