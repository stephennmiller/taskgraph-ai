/**
 * @fileoverview Task dependencies as Jira issue links of type "Blocks". Each
 * issue keeps which ones push added, in a property of its own: a link
 * someone made stays, and one they took off isn't made again
 */

import {
	ERROR_CODES,
	TaskGraphError
} from '../../../common/errors/taskgraph-error.js';
import type { IssueRef } from '../types.js';
import type { IssueRelations } from './issue-tracker.interface.js';
import { type JiraApi, statusOfFailure } from './jira-api.js';

/** The issue property that holds the IDs of the blockers push linked */
const PUSHED = 'taskgraph-blockers';
/** The most issues Jira returns for one bulk fetch */
const PAGE_SIZE = 100;

interface LinkedIssue {
	id: string;
	key: string;
	fields: {
		issuelinks?: Array<{
			id: string;
			type: { id: string };
			/** Set when this issue "is blocked by" the other */
			inwardIssue?: { id: string };
		}>;
	};
	properties?: Record<string, unknown>;
}

const pushedOn = (issue: LinkedIssue): string[] => {
	const record = issue.properties?.[PUSHED] as { ids?: unknown } | undefined;
	const ids = record?.ids;
	return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
};

export class JiraLinks {
	private type?: Promise<{ id: string; name: string }>;

	constructor(private readonly api: JiraApi) {}

	/** @throws when the site has no "Blocks" links */
	async blockedBy(numbers: IssueRef[]): Promise<Map<IssueRef, IssueRelations>> {
		const type = await this.blocks();
		const relations = new Map<IssueRef, IssueRelations>();
		for (let at = 0; at < numbers.length; at += PAGE_SIZE) {
			const { issues } = await this.api.request('POST', 'issue/bulkfetch', {
				issueIdsOrKeys: numbers.slice(at, at + PAGE_SIZE),
				fields: ['issuelinks'],
				properties: [PUSHED]
			});
			for (const issue of issues as LinkedIssue[]) {
				relations.set(issue.key, {
					id: issue.id,
					blockedBy: this.blockersOf(issue, type.id).map((b) => b.id),
					pushed: pushedOn(issue)
				});
			}
		}
		return relations;
	}

	async change(
		change: 'add' | 'remove',
		issueId: string,
		blockerId: string
	): Promise<void> {
		const type = await this.blocks();
		const issue: LinkedIssue = await this.api.request(
			'GET',
			`issue/${issueId}?fields=issuelinks&properties=${PUSHED}`
		);
		const there = this.blockersOf(issue, type.id).filter(
			(b) => b.id === blockerId
		);
		const pushed = pushedOn(issue).filter((id) => id !== blockerId);
		if (change === 'add') {
			// Someone linked it since the plan: it is theirs
			if (there.length > 0) return;
			// Reads "<inward issue> blocks <outward issue>"
			await this.api.request('POST', 'issueLink', {
				type: { name: type.name },
				inwardIssue: { id: blockerId },
				outwardIssue: { id: issueId }
			});
			pushed.push(blockerId);
		} else {
			for (const { link } of there) {
				await this.api.request('DELETE', `issueLink/${link}`);
			}
		}
		await this.api.request(
			'PUT',
			`issue/${issueId}/properties/${PUSHED}`,
			// Jira takes no empty value, which a bare list can be
			{ ids: pushed }
		);
	}

	private blockersOf(issue: LinkedIssue, type: string) {
		return (issue.fields.issuelinks ?? []).flatMap((link) =>
			link.type.id === type && link.inwardIssue
				? [{ id: link.inwardIssue.id, link: link.id }]
				: []
		);
	}

	private blocks(): Promise<{ id: string; name: string }> {
		this.type ??= this.readBlocks();
		return this.type;
	}

	private async readBlocks(): Promise<{ id: string; name: string }> {
		const lacks = (why: string) =>
			new TaskGraphError(why, ERROR_CODES.API_ERROR);
		const { issueLinkTypes } = await this.api
			.request('GET', 'issueLinkType')
			.catch((error) => {
				if (statusOfFailure(error) !== 404) throw error;
				throw lacks('issue linking is turned off in Jira');
			});
		const type = (issueLinkTypes as Array<{ id: string; name: string }>).find(
			(t) => t.name.toLowerCase() === 'blocks'
		);
		if (type) return type;
		throw lacks('Jira has no link type named "Blocks"');
	}
}
