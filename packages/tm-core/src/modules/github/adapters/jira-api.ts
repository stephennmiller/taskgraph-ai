/**
 * @fileoverview Requests to Jira Cloud's REST API v3: the sign-in, waiting
 * out rate limits, and errors that say what to do
 */

import {
	ERROR_CODES,
	errorWithHint
} from '../../../common/errors/taskgraph-error.js';
import { defaultSleep } from './cli-api.js';
import { JIRA_SIGN_IN_HINT, jiraAuthorization } from './jira-config.js';

const MAX_RETRIES = 3;
const MAX_WAIT_MS = 120_000;

export interface JiraApiOptions {
	host: string;
	env?: NodeJS.ProcessEnv;
	/** Injectable for tests */
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	/** How long one request may take; defaults to 60 seconds */
	timeoutMs?: number;
}

/** What Jira said about a failed request: its status, and the fields at fault */
interface JiraFailure {
	status?: number;
	fields?: string[];
}

/** The HTTP status Jira refused with; undefined for any other error */
export const statusOfFailure = (error: unknown): number | undefined =>
	(error as JiraFailure).status;

/** The IDs of the fields Jira refused the request for */
export const refusedFields = (error: unknown): string[] =>
	(error as JiraFailure).fields ?? [];

/** Jira answers `{ errorMessages: [], errors: { field: message } }` */
function errorText(data: any): string {
	return [
		...(Array.isArray(data?.errorMessages) ? data.errorMessages : []),
		...Object.entries(data?.errors ?? {}).map(([field, m]) => `${field}: ${m}`)
	].join('; ');
}

export class JiraApi {
	constructor(private readonly options: JiraApiOptions) {}

	async request(
		method: string,
		path: string,
		body?: unknown,
		hint?: string
	): Promise<any> {
		const { host, env = process.env, timeoutMs = 60_000 } = this.options;
		const Authorization = jiraAuthorization(env);
		const failed = (status: number | string, message: string, fix = hint) =>
			errorWithHint(
				status === 401
					? ERROR_CODES.AUTHENTICATION_ERROR
					: ERROR_CODES.API_ERROR,
				`Jira request ${method} ${path} failed (${status}): ${message}`,
				fix
			);
		for (let attempt = 0; ; attempt++) {
			let response: Response;
			let raw: string;
			try {
				response = await (this.options.fetch ?? fetch)(
					`https://${host}/rest/api/3/${path}`,
					{
						method,
						headers: {
							Authorization,
							Accept: 'application/json',
							...(body !== undefined && { 'Content-Type': 'application/json' })
						},
						body: body === undefined ? undefined : JSON.stringify(body),
						// Jira's API doesn't redirect; the sign-in goes nowhere else
						redirect: 'error',
						signal: AbortSignal.timeout(timeoutMs)
					}
				);
				raw = await response.text();
			} catch (error) {
				const { message, cause } = error as Error;
				throw failed(
					'no response',
					cause instanceof Error ? cause.message : message,
					`Check your connection, and that https://${host} is your site`
				);
			}
			let data: any = null;
			try {
				data = raw ? JSON.parse(raw) : null;
			} catch {
				// An HTML error page: the status says it
			}
			if (response.ok) return data;

			const { status, headers } = response;
			const retryAfter = Number(headers.get('retry-after'));
			// 429 means not done, so any request can go again
			if (
				(status === 429 || (status === 503 && retryAfter > 0)) &&
				attempt < MAX_RETRIES
			) {
				const wait = retryAfter > 0 ? retryAfter * 1000 : 5000 * 2 ** attempt;
				await (this.options.sleep ?? defaultSleep)(Math.min(wait, MAX_WAIT_MS));
				continue;
			}
			if (status === 401) {
				throw failed(
					status,
					'Jira did not accept JIRA_EMAIL and JIRA_API_TOKEN',
					`The token may be wrong or expired. ${JIRA_SIGN_IN_HINT}`
				);
			}
			throw Object.assign(
				failed(status, errorText(data) || response.statusText),
				{
					status,
					fields: Object.keys(data?.errors ?? {})
				} satisfies JiraFailure
			);
		}
	}
}
