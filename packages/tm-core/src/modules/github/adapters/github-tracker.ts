/**
 * @fileoverview GitHub as the issue tracker, through the `gh` CLI
 */

import { runCli } from '../../../common/utils/git-utils.js';
import { GhCliClient } from './gh-cli-client.js';
import type { IssueClient, IssueTracker } from './issue-tracker.interface.js';

export class GitHubTracker implements IssueTracker {
	readonly name = 'GitHub';
	readonly cli = 'gh';
	readonly signInHint = 'Install the GitHub CLI, then run `gh auth login`';

	/** @param clientFor Builds the client for `owner/name`; defaults to the `gh` CLI client */
	constructor(
		private readonly projectRoot: string,
		private readonly clientFor?: (repo: string) => IssueClient
	) {}

	async cliAvailable(): Promise<boolean> {
		const { error } = await runCli('gh', ['auth', 'status'], {
			cwd: this.projectRoot
		});
		return !error;
	}

	/** From `gh api user`; null when gh is missing, signed out or doesn't answer within 10 seconds */
	async viewer(): Promise<string | null> {
		try {
			const { stdout, error } = await runCli(
				'gh',
				['api', 'user', '--jq', '.login'],
				{
					cwd: this.projectRoot,
					timeoutMs: 10_000
				}
			);
			const login = stdout.trim().toLowerCase();
			return error || !login ? null : login;
		} catch {
			return null;
		}
	}

	async detectRepo(): Promise<string | null> {
		const { stdout, error } = await runCli(
			'gh',
			['repo', 'view', '--json', 'name,owner'],
			{ cwd: this.projectRoot }
		);
		if (error) return null;
		try {
			const info = JSON.parse(stdout) as {
				name: string;
				owner: { login: string };
			};
			return `${info.owner.login}/${info.name}`;
		} catch {
			return null;
		}
	}

	client(repo: string): IssueClient {
		return this.clientFor
			? this.clientFor(repo)
			: new GhCliClient(repo, { cwd: this.projectRoot });
	}
}
