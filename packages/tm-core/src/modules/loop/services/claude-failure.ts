/**
 * @fileoverview Why a failed Claude Code run failed (#1280). Two kinds: an
 * outage, which has nothing to do with the task and would fail the next one
 * too (a usage limit, a rejected sign-in, a billing hold, an API that is down
 * or overloaded), and everything else.
 *
 * A failed API request ends a run with a `result` event of subtype `success`
 * and `is_error: true`: its `result` is the error's text, `api_error_status`
 * the HTTP status, and the assistant event before it has the error's kind in
 * `error`. Only a run that says it failed is read, or the output of a process
 * that failed without a result event: a reply that merely mentions a limit
 * never counts. ai/ai-errors.ts reads the AI SDK's error objects instead,
 * which this output has none of.
 */

import { stripTerminalControls } from '../../../common/utils/index.js';
import type { LoopOutage } from '../types.js';
import type { ClaudeRunResult } from './stream-events.js';

/** The assistant event's `error` (the Agent SDK's SDKAssistantMessageError); the rest are the task's */
const KIND_OUTAGE = new Map<string, LoopOutage>([
	['authentication_failed', 'sign-in'],
	['oauth_org_not_allowed', 'sign-in'],
	['cloud_credential_error', 'sign-in'],
	['billing_error', 'account'],
	['account_on_hold', 'account'],
	['verification_required', 'account'],
	['rate_limit', 'limit'],
	['overloaded', 'unavailable'],
	['server_error', 'unavailable']
]);

function statusOutage(status: number | undefined): LoopOutage | undefined {
	if (status === 401 || status === 403) return 'sign-in';
	if (status === 402) return 'account';
	if (status === 429) return 'limit';
	return status !== undefined && status >= 500 ? 'unavailable' : undefined;
}

/**
 * What Claude Code prints for each (https://code.claude.com/docs/en/errors),
 * for versions without the fields above. Matched at the start of a line only.
 */
const TEXT_OUTAGE: [RegExp, LoopOutage][] = [
	[
		/^(Claude AI usage limit reached|You've hit your [^.]*limit|You're out of (extra )?usage)/i,
		'limit'
	],
	[
		/^(Not logged in\b|Invalid API key\b|Failed to authenticate\b|OAuth token (revoked|has expired)|Please run \/login)/i,
		'sign-in'
	],
	[
		/^(Credit balance (is )?too low|Your ANTHROPIC_API_KEY belongs to a disabled organization)/i,
		'account'
	],
	[
		/^(API Error: )?(Unable to connect to API|Can't reach the API server|No internet route|Couldn't connect through your proxy|Server is temporarily limiting requests|Repeated 529)/i,
		'unavailable'
	]
];
const API_ERROR_STATUS = /^API Error\b\D{0,40}([45]\d\d)\b/i;

function textOutage(line: string): LoopOutage | undefined {
	return (
		TEXT_OUTAGE.find(([pattern]) => pattern.test(line))?.[1] ??
		statusOutage(Number(API_ERROR_STATUS.exec(line)?.[1] ?? Number.NaN))
	);
}

/** Room for the message and a way to fix it, not for a whole response body */
const MAX_TEXT = 200;

/** One plain line: it goes into a note, the progress file and the terminal */
function oneLine(text: string): string {
	const line = stripTerminalControls(text, { singleLine: true });
	return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT - 1)}…` : line;
}

export interface ClaudeFailure {
	/** Set when the failure isn't the task's */
	outage?: LoopOutage;
	/** Claude's last error text, on one line; absent when it printed none */
	text?: string;
}

/**
 * Read a run that failed: it exited non-zero, or its result says so.
 * @param stray - What the process printed that isn't a stream-json event
 */
export function claudeFailure(
	run: ClaudeRunResult | undefined,
	stray: string
): ClaudeFailure {
	// Claude Code stopped at a cap loop gave it
	if (run?.capHit) return { text: run.capHit };
	if (run?.failed) {
		const text = oneLine(run.failed.text);
		// A refusal's text is the model's own
		const outage = run.failed.refused
			? undefined
			: (KIND_OUTAGE.get(run.failed.kind ?? '') ??
				statusOutage(run.failed.apiStatus) ??
				textOutage(text));
		return {
			...(outage ? { outage } : {}),
			...(text || outage
				? { text: text || `API error (${run.failed.kind ?? 'unknown'})` }
				: {})
		};
	}
	const lines = stray
		.split('\n')
		.map(oneLine)
		// A cut-off event isn't an error's text
		.filter((line) => line && !/^[[{]/.test(line));
	// A run that ended well, in a process that then failed: no outage
	if (!run) {
		for (const text of lines) {
			const outage = textOutage(text);
			if (outage) return { outage, text };
		}
	}
	const text =
		[...lines].reverse().find((line) => /\berror\b/i.test(line)) ??
		lines.at(-1);
	return text ? { text } : {};
}
