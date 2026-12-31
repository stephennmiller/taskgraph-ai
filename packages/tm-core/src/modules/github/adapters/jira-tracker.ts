/**
 * @fileoverview Jira Cloud as the issue tracker, over its REST API. Set up
 * by `jira` in config.json and JIRA_EMAIL and JIRA_API_TOKEN
 */

import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';
import type { IssueTracker } from './issue-tracker.interface.js';
import { JiraClient, type JiraClientOptions } from './jira-client.js';
import {
	JIRA_SIGN_IN_HINT,
	type JiraConfig,
	readJiraConfig
} from './jira-config.js';

export class JiraTracker implements IssueTracker {
	readonly name = 'Jira';
	readonly signInHint = JIRA_SIGN_IN_HINT;
	private readonly config: JiraConfig;

	/**
	 * @param jira The `jira` section of config.json
	 * @param labelPrefix `github.labelPrefix`
	 */
	constructor(
		jira: unknown,
		private readonly labelPrefix: string,
		private readonly overrides: Partial<JiraClientOptions> = {}
	) {
		this.config = readJiraConfig(jira);
		if (/\s/.test(labelPrefix)) {
			throw errorWithHint(
				ERROR_CODES.INVALID_CONFIGURATION,
				`github.labelPrefix in .taskgraph/config.json is ${JSON.stringify(labelPrefix)}, and Jira labels can't hold spaces`,
				'Use a prefix without spaces, or remove it'
			);
		}
	}

	get linkHost(): string {
		return this.config.host;
	}

	/**
	 * What `taskgraph doctor` asks: can the account open the project
	 * @returns The project, such as `PROJ on acme.atlassian.net`
	 * @throws With a hint, when it can't be signed in to or reached
	 */
	async check(): Promise<string> {
		const client = this.client(this.config.project, 10_000);
		await client.getViewer();
		const { fullName } = await client.getRepo();
		return `${fullName} on ${this.config.host}`;
	}

	async cliAvailable(): Promise<boolean> {
		return this.client(this.config.project, 10_000)
			.getViewer()
			.then(
				() => true,
				() => false
			);
	}

	/** The account's display name: Jira has no logins */
	async viewer(): Promise<string | null> {
		return this.client(this.config.project, 10_000)
			.viewerName()
			.then(
				(name) => name || null,
				() => null
			);
	}

	/** The project config.json names; a checkout doesn't say */
	async detectRepo(): Promise<string> {
		return this.config.project;
	}

	client(repo: string, timeoutMs?: number): JiraClient {
		const { project: _, ...config } = this.config;
		return new JiraClient(repo, {
			...config,
			labelPrefix: this.labelPrefix,
			timeoutMs,
			...this.overrides
		});
	}
}
