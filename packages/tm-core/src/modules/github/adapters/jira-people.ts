/**
 * @fileoverview Jira accounts for task assignees. Jira hides emails from
 * most readers, so a task holds the account's display name, lowercase; an
 * email or part of a name works too, as long as it finds one person
 */

import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';
import { stripTerminalControls } from '../../../common/utils/terminal-text.js';
import { type JiraApi, statusOfFailure } from './jira-api.js';

export interface JiraUser {
	accountId: string;
	displayName?: string;
	/** Only when the account shows it to whoever asks */
	emailAddress?: string;
}

/** An account as a task's assignee */
export const assigneeNameOf = (user: JiraUser): string =>
	stripTerminalControls(user.displayName ?? '', { singleLine: true })
		.trim()
		.toLowerCase();

export class JiraPeople {
	/** Account ID per name asked for, or why there is none */
	private readonly found = new Map<string, { id?: string; reason: string }>();

	constructor(
		private readonly api: JiraApi,
		private readonly project: string
	) {}

	/** Why each of the names can't be assigned, for the ones that can't */
	async unassignable(names: string[]): Promise<Map<string, string>> {
		const reasons = new Map<string, string>();
		if (names.length === 0) return reasons;
		const { permissions } = await this.api.request(
			'GET',
			`mypermissions?projectKey=${this.project}&permissions=ASSIGN_ISSUES`
		);
		const allowed = permissions?.ASSIGN_ISSUES?.havePermission !== false;
		for (const name of names) {
			const { id, reason } = allowed
				? await this.find(name)
				: { id: undefined, reason: `you can't assign issues there` };
			if (!id) reasons.set(name, reason);
		}
		return reasons;
	}

	/** @throws INVALID_INPUT when no one account matches */
	async accountOf(name: string): Promise<string> {
		const { id, reason } = await this.find(name);
		if (id) return id;
		throw errorWithHint(
			ERROR_CODES.INVALID_INPUT,
			`Can't assign ${JSON.stringify(name)} in ${this.project}: ${reason}`,
			'Use the email or full name of someone in the Jira project'
		);
	}

	/** Whether `user` is the one a task names */
	async is(user: JiraUser, name: string): Promise<boolean> {
		return (
			assigneeNameOf(user) === name ||
			(await this.find(name)).id === user.accountId
		);
	}

	private async find(name: string): Promise<{ id?: string; reason: string }> {
		const known = this.found.get(name);
		if (known) return known;
		const answer = await this.search(name);
		this.found.set(name, answer);
		return answer;
	}

	private async search(name: string): Promise<{ id?: string; reason: string }> {
		let users: JiraUser[];
		try {
			users = await this.api.request(
				'GET',
				`user/assignable/search?project=${this.project}&query=${encodeURIComponent(name)}`
			);
		} catch (error) {
			const status = statusOfFailure(error);
			if (status !== 400 && status !== 403 && status !== 404) throw error;
			return { reason: `you can't look people up there` };
		}
		const exact = users.filter(
			(u) =>
				assigneeNameOf(u) === name || u.emailAddress?.toLowerCase() === name
		);
		// Jira finds `sam` in Samantha too: only a whole part of a name will
		// do. A hidden email can't be compared, so what it finds counts
		const close = users.filter(
			(u) =>
				(name.includes('@') && !u.emailAddress) ||
				assigneeNameOf(u).split(' ').includes(name)
		);
		const matches = exact.length > 0 ? exact : close;
		return matches.length === 1
			? { id: matches[0].accountId, reason: '' }
			: {
					reason:
						matches.length === 0
							? 'no one there matches'
							: `${matches.length} people match`
				};
	}
}
