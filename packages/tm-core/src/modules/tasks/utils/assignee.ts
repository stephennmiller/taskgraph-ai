/**
 * @fileoverview Task assignees: GitHub or GitLab usernames, or with Jira names or
 * emails. Stored lowercase so a task, a filter and an issue's assignees compare
 * with plain equality
 */

import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';

/**
 * GitHub logins: letters, digits, hyphens; Enterprise Managed Users add
 * `_shortcode`. GitLab usernames may also hold dots
 */
const LOGIN_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/** A Jira account's name or email: one line without control characters */
const NAME_PATTERN = /^[^\p{Cc}\p{Zl}\p{Zp}]{1,255}$/u;

/**
 * The assignee to store for `value`, or null to clear the assignee (an empty
 * value). A leading `@` is dropped. Throws INVALID_INPUT for anything that
 * can't be a GitHub or GitLab username.
 * @param names Take a name or email instead, for a project on Jira
 */
export function normalizeAssignee(value: string, names = false): string | null {
	const login = value.trim().replace(/^@/, '').toLowerCase();
	if (!login) return null;
	if (names && !NAME_PATTERN.test(login)) {
		throw errorWithHint(
			ERROR_CODES.INVALID_INPUT,
			`${JSON.stringify(value)} isn't a name or email`,
			'Pass the full name or email of a Jira account, or an empty value to clear it'
		);
	}
	if (!names && !LOGIN_PATTERN.test(login)) {
		throw errorWithHint(
			ERROR_CODES.INVALID_INPUT,
			`"${value}" isn't a GitHub or GitLab username`,
			'Pass a username such as `octocat`, or an empty value to clear it'
		);
	}
	return login;
}

/**
 * `item`'s assignee as sync and filters compare it: lowercase, since a
 * hand-edited file may hold `Alice`; undefined when it isn't a string
 */
export function assigneeOf(item: { assignee?: unknown }): string | undefined {
	return typeof item.assignee === 'string'
		? item.assignee.toLowerCase() || undefined
		: undefined;
}
