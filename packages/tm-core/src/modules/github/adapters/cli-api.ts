/**
 * @fileoverview One REST call through `gh api -i` or `glab api -i`: the
 * body goes to stdin, never onto the command line; rate limits are retried
 */

import {
	ERROR_CODES,
	errorWithHint,
	TaskGraphError
} from '../../../common/errors/taskgraph-error.js';
import { runCli } from '../../../common/utils/git-utils.js';
import type { IssueRef } from '../types.js';
import { envTokenVar } from './glab-env.js';

const MAX_RETRIES = 3;
const MAX_WAIT_MS = 120_000;

export const defaultSleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface CliResponse {
	status: number;
	headers: Record<string, string>;
	data: any;
}

export interface ApiOptions {
	command: 'gh' | 'glab';
	/** Name in error messages */
	tracker: string;
	/** `owner/name` or `group/project`, as the person wrote it, for hints */
	repo: string;
	/** GitLab's host, for the sign-in hint */
	hostname?: string;
	/** Put before the method and path, such as `--hostname gitlab.com` */
	extraArgs?: string[];
	/** Sent with a body; older `glab` versions name no content type */
	bodyArgs?: string[];
	env?: NodeJS.ProcessEnv;
	cwd?: string;
	timeoutMs?: number;
	sleep: (ms: number) => Promise<void>;
}

/** `issues/<number>` for a request path; GitHub and GitLab have no keys */
export function issuePath(issue: IssueRef): string {
	if (!Number.isSafeInteger(issue) || Number(issue) < 1) {
		throw new TaskGraphError(
			`${JSON.stringify(issue)} is not an issue number`,
			ERROR_CODES.INVALID_INPUT
		);
	}
	return `issues/${issue}`;
}

/** Split `api -i` output into status, headers and JSON body */
function parseResponse(stdout: string): CliResponse {
	let rest = stdout;
	let status = 0;
	let headers: Record<string, string> = {};
	// A redirect can put several header blocks in front of the body
	while (rest.startsWith('HTTP/')) {
		const split = rest.search(/\r?\n\r?\n/);
		const head = split === -1 ? rest : rest.slice(0, split);
		const [statusLine, ...headerLines] = head.split(/\r?\n/);
		status = Number(statusLine.split(' ')[1]);
		headers = {};
		for (const line of headerLines) {
			const idx = line.indexOf(':');
			if (idx > 0) {
				headers[line.slice(0, idx).trim().toLowerCase()] = line
					.slice(idx + 1)
					.trim();
			}
		}
		rest = split === -1 ? '' : rest.slice(split).replace(/^\r?\n\r?\n/, '');
	}
	let data: any = null;
	if (rest.trim()) {
		try {
			data = JSON.parse(rest);
		} catch {
			data = rest;
		}
	}
	return { status, headers, data };
}

/** `gh` reads a token from these; the last two are for GitHub Enterprise Server */
const GH_TOKEN_VARS = [
	'GH_TOKEN',
	'GITHUB_TOKEN',
	'GH_ENTERPRISE_TOKEN',
	'GITHUB_ENTERPRISE_TOKEN'
];

/** What to do about a CLI that isn't installed (`missing`) or can't sign in */
export function cliSignInHint(
	command: string,
	missing: boolean,
	hostname?: string
): string {
	// `origin` names the host, and people paste this: nothing a shell would run
	const host =
		hostname && hostname !== 'gitlab.com' && /^\w[\w.-]*$/.test(hostname)
			? ` --hostname ${hostname}`
			: '';
	// A token in the environment wins over `auth login`, so signing in can't help
	const token =
		command === 'gh'
			? GH_TOKEN_VARS.filter((name) => process.env[name]).join(' or ')
			: envTokenVar(hostname ?? 'gitlab.com');
	if (!missing && token) {
		return `Check that the token in ${token} still works, or unset it and run \`${command} auth login${host}\``;
	}
	const signIn = `run \`${command} auth login${host}\``;
	return missing
		? `Install the ${command === 'gh' ? 'GitHub' : 'GitLab'} CLI, then ${signIn}`
		: `R${signIn.slice(1)}, then try again`;
}

/** The error for a sync whose CLI is missing or can't sign in */
export function cliError(
	command: string,
	missing: boolean,
	hostname?: string
): TaskGraphError {
	return errorWithHint(
		ERROR_CODES.MISSING_CONFIGURATION,
		missing
			? `${command} isn't installed`
			: `${command} couldn't sign in to ${hostname ?? 'GitHub'}`,
		cliSignInHint(command, missing, hostname)
	);
}

/** A request about one issue, or its assignees */
const ONE_ISSUE = /\/issues\/(\d+)(\/assignees)?$/;

/** What to do about a request the tracker refused; undefined when unclear */
function refusedHint(
	{ tracker, command, repo, hostname }: ApiOptions,
	status: number,
	method: string,
	message: string
): string | undefined {
	if (status === 429 || (status === 403 && /rate limit/i.test(message))) {
		return `${tracker} is limiting requests. Wait a few minutes, then try again`;
	}
	if (status !== 403 && status !== 404) return undefined;
	const token =
		command === 'gh'
			? GH_TOKEN_VARS.find((name) => process.env[name])
			: envTokenVar(hostname ?? 'gitlab.com');
	const account = token
		? `the token in ${token}`
		: `the account \`${command} auth status\` shows`;
	// GitHub answers 404 to a write on a public repository too
	return status === 404 && method === 'GET'
		? `Check the name ${repo}, and that ${account} can open it`
		: `Check that ${account} can read and write issues in ${repo}`;
}

export async function apiRequest(
	options: ApiOptions,
	method: string,
	path: string,
	body?: unknown
): Promise<CliResponse> {
	const args = ['api', '-i', ...(options.extraArgs ?? []), '-X', method, path];
	if (body !== undefined) {
		args.push(...(options.bodyArgs ?? []), '--input', '-');
	}
	const input = body === undefined ? undefined : JSON.stringify(body);

	for (let attempt = 0; ; attempt++) {
		const { stdout, stderr, error } = await runCli(options.command, args, {
			cwd: options.cwd,
			env: options.env,
			input,
			timeoutMs: options.timeoutMs
		});
		const response = parseResponse(stdout);
		if (response.status > 0 && response.status < 400) return response;

		const retryAfter = Number(response.headers['retry-after']);
		const rateLimited = response.status === 403 || response.status === 429;
		if (rateLimited && retryAfter > 0 && attempt < MAX_RETRIES) {
			await options.sleep(Math.min(retryAfter * 1000, MAX_WAIT_MS));
			continue;
		}

		const missing = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
		// Signed out, `gh` and `glab` ask for `auth login` without a request
		const signedOut =
			response.status === 401 ||
			(response.status === 0 && /\bauth login\b/.test(stderr));
		if (missing || signedOut) {
			throw cliError(options.command, missing, options.hostname);
		}

		const message =
			errorText(response.data) || stderr.trim() || `${options.command} failed`;
		const { status } = response;
		// Push skips an issue that is gone. GitHub answers 410 for a deleted one,
		// and 404 to a write the token may not make: only a read's 404 counts
		const issue = ONE_ISSUE.exec(path)?.[1];
		if (issue && (status === 410 || (status === 404 && method === 'GET'))) {
			throw new TaskGraphError(
				`Issue #${issue} was deleted in ${options.tracker}, or your account can't see it (${status})`,
				ERROR_CODES.NOT_FOUND
			);
		}
		throw Object.assign(
			new TaskGraphError(
				`${options.tracker} request ${method} ${path} failed (${status || 'no response'}): ${message}`,
				ERROR_CODES.API_ERROR,
				{ operation: `${options.command}-api`, resource: path }
			),
			{ hint: refusedHint(options, status, method, message) }
		);
	}
}

/** GitHub answers `{ message }`; GitLab `{ message }` (a string or a map of field errors) or `{ error }` */
function errorText(data: any): string | undefined {
	const message = data?.message ?? data?.error;
	if (!message) return undefined;
	return typeof message === 'string' ? message : JSON.stringify(message);
}
