/**
 * @fileoverview GitLab as the issue tracker, through the `glab` CLI, and
 * picking the tracker from the project's `origin` remote
 */

import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';
import { runCli, runGitSync } from '../../../common/utils/git-utils.js';
import { DEFAULT_LABEL_PREFIX } from '../services/issue-renderer.js';
import { GitHubTracker } from './github-tracker.js';
import { GlabCliClient } from './glab-cli-client.js';
import { envTokenHost, glabEnv, hasEnvToken } from './glab-env.js';
import type { IssueClient, IssueTracker } from './issue-tracker.interface.js';
import { picksJira } from './jira-config.js';
import { JiraTracker } from './jira-tracker.js';

/**
 * Host and project path of a git remote URL: `https://host/a/b.git`,
 * `ssh://git@host:22/a/b.git` or `git@host:a/b.git`; null for anything else
 */
export function parseRemote(
	url: string
): { host: string; path: string } | null {
	const match =
		/^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i.exec(
			url
		) ?? /^(?:[^@/]+@)?([^/:]+):(?!\/)(.+?)(?:\.git)?\/?$/.exec(url);
	return match ? { host: match[1].toLowerCase(), path: match[2] } : null;
}

/** The `origin` remote's URL, or null outside a checkout or without one */
function originUrl(projectRoot: string): string | null {
	try {
		return (
			runGitSync(['remote', 'get-url', 'origin'], { cwd: projectRoot })
				.toString()
				.trim() || null
		);
	} catch {
		return null;
	}
}

export interface TrackerSettings {
	/** `issues.tracker` from config.json */
	choice?: unknown;
	/** The `jira` section of config.json */
	jira?: unknown;
	/** Reads `github.labelPrefix`, which throws when it isn't usable */
	labelPrefix?: () => string;
}

/**
 * The tracker config.json names, or else Jira when it has a `jira` section,
 * GitLab when `origin` is on a host named like GitLab, and GitHub otherwise.
 * A self-managed GitLab on another host name needs the setting
 */
export function detectTracker(
	projectRoot: string,
	{ choice, jira, labelPrefix = () => DEFAULT_LABEL_PREFIX }: TrackerSettings
): IssueTracker {
	if (picksJira(choice, jira)) {
		return new JiraTracker(jira, labelPrefix());
	}
	if (choice !== undefined && choice !== 'github' && choice !== 'gitlab') {
		throw errorWithHint(
			ERROR_CODES.INVALID_CONFIGURATION,
			`issues.tracker in .taskgraph/config.json is ${JSON.stringify(choice)}, which is not a tracker`,
			'Set it to "github", "gitlab" or "jira", or remove it to go by the origin remote'
		);
	}
	if (choice === 'github') return new GitHubTracker(projectRoot);
	const url = originUrl(projectRoot);
	const remote = url ? parseRemote(url) : null;
	if (remote && (choice === 'gitlab' || remote.host.includes('gitlab'))) {
		return new GitLabTracker(projectRoot, remote.host);
	}
	return choice === 'gitlab'
		? new GitLabTracker(projectRoot, envTokenHost())
		: new GitHubTracker(projectRoot);
}

export class GitLabTracker implements IssueTracker {
	readonly name = 'GitLab';
	readonly cli = 'glab';
	readonly signInHint = 'Install the GitLab CLI, then run `glab auth login`';

	get linkHost(): string {
		return this.hostname;
	}

	/** @param clientFor Builds the client for a project path; defaults to the `glab` CLI client */
	constructor(
		private readonly projectRoot: string,
		private readonly hostname: string,
		private readonly clientFor?: (repo: string) => IssueClient
	) {}

	async cliAvailable(): Promise<boolean> {
		// `auth status` knows only the hosts `glab auth login` saved
		if (hasEnvToken(this.hostname)) return (await this.viewer()) !== null;
		const { error } = await runCli(
			'glab',
			['auth', 'status', `--hostname=${this.hostname}`],
			{ cwd: this.projectRoot, env: glabEnv(this.hostname) }
		);
		return !error;
	}

	/**
	 * From `glab api user`; null when glab is missing, signed out or doesn't
	 * answer within 10 seconds. `next --claim` asks in any checkout, so a host
	 * that only `origin` vouches for is asked nothing until it is signed in to
	 */
	async viewer(): Promise<string | null> {
		try {
			if (envTokenHost() !== this.hostname && !(await this.cliAvailable())) {
				return null;
			}
			const { stdout, error } = await runCli(
				'glab',
				['api', `--hostname=${this.hostname}`, 'user'],
				{
					cwd: this.projectRoot,
					env: glabEnv(this.hostname),
					timeoutMs: 10_000
				}
			);
			if (error) return null;
			const login = String(JSON.parse(stdout).username ?? '').toLowerCase();
			return login || null;
		} catch {
			return null;
		}
	}

	/** The project path from `origin`, which is on this host */
	async detectRepo(): Promise<string | null> {
		const url = originUrl(this.projectRoot);
		const remote = url ? parseRemote(url) : null;
		return remote?.host === this.hostname ? remote.path : null;
	}

	client(repo: string): IssueClient {
		return this.clientFor
			? this.clientFor(repo)
			: new GlabCliClient(repo, {
					hostname: this.hostname,
					cwd: this.projectRoot
				});
	}
}
