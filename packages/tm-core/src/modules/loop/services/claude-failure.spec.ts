import { describe, expect, it } from 'vitest';
import { claudeFailure } from './claude-failure.js';
import { findResultEvent } from './stream-events.js';

const LIMIT = "You've hit your session limit · resets 3:45pm";

/** stream-json of a run that ended on a failed API request, as Claude Code prints it */
const failedRun = (
	result: string,
	fields: { error?: string; api_error_status?: number | null } & Record<
		string,
		unknown
	> = {}
) => {
	const { error, ...envelope } = fields;
	return findResultEvent(
		[
			{ type: 'assistant', message: { content: [] }, ...(error && { error }) },
			{
				type: 'result',
				subtype: 'success',
				is_error: true,
				result,
				...envelope
			}
		]
			.map((event) => JSON.stringify(event))
			.join('\n')
	);
};

describe('claudeFailure', () => {
	it.each([
		['rate_limit', 'limit'],
		['authentication_failed', 'sign-in'],
		['billing_error', 'account'],
		['overloaded', 'unavailable']
	])('reads the %s kind as %s, whatever the text', (error, outage) => {
		expect(claudeFailure(failedRun('Nope', { error }), '')).toEqual({
			outage,
			text: 'Nope'
		});
	});

	it.each([
		[401, 'sign-in'],
		[402, 'account'],
		[429, 'limit'],
		[529, 'unavailable']
	])('reads API status %i as %s', (api_error_status, outage) => {
		expect(
			claudeFailure(failedRun('Nope', { api_error_status }), '').outage
		).toBe(outage);
	});

	it.each([
		[LIMIT, 'limit'],
		['Claude AI usage limit reached|1766800000', 'limit'],
		['API Error: Request rejected (429)', 'limit'],
		['Not logged in · Please run /login', 'sign-in'],
		['Invalid API key · Fix external API key', 'sign-in'],
		['Credit balance is too low', 'account'],
		['API Error: 500 overloaded', 'unavailable'],
		['API Error: Repeated 529 Overloaded errors', 'unavailable'],
		['Unable to connect to API (ENOTFOUND)', 'unavailable']
	])(
		'reads "%s" from a failed result and from a process without one',
		(text, outage) => {
			expect(claudeFailure(failedRun(text), '')).toEqual({ outage, text });
			expect(claudeFailure(undefined, `starting\n${text}\n`)).toEqual({
				outage,
				text
			});
		}
	);

	it('is no outage when the task’s own request was refused as invalid', () => {
		const text = 'API Error: 400 messages: too long';

		expect(
			claudeFailure(
				failedRun(text, { error: 'invalid_request', api_error_status: 400 }),
				''
			)
		).toEqual({ text });
	});

	it('is no outage when the model declined, whatever it wrote', () => {
		expect(
			claudeFailure(failedRun(LIMIT, { stop_reason: 'refusal' }), '')
		).toEqual({ text: LIMIT });
	});

	it('is no outage when the run ended well and its process then failed', () => {
		const run = findResultEvent(
			JSON.stringify({
				type: 'result',
				subtype: 'success',
				is_error: false,
				result: LIMIT
			})
		);

		expect(claudeFailure(run, `${LIMIT}\nError: hook failed\n`)).toEqual({
			text: 'Error: hook failed'
		});
	});

	it('is no outage when a line only mentions one', () => {
		expect(
			claudeFailure(undefined, 'test: shows "Not logged in" on a 429\n').outage
		).toBeUndefined();
	});

	it('ignores a subagent’s error', () => {
		const run = findResultEvent(
			[
				{ type: 'assistant', message: { content: [] } },
				{
					type: 'assistant',
					message: { content: [] },
					parent_tool_use_id: 't1',
					error: 'rate_limit'
				},
				{ type: 'result', is_error: true, result: 'Gave up' }
			]
				.map((event) => JSON.stringify(event))
				.join('\n')
		);

		expect(claudeFailure(run, '')).toEqual({ text: 'Gave up' });
	});

	it('gives one plain, short line', () => {
		const { text } = claudeFailure(
			undefined,
			`\x1b[31mError: ${'x'.repeat(500)}\x1b[0m\n    at main.js:1\n`
		);

		expect(text).toMatch(/^Error: x+…$/);
		expect(text).toHaveLength(200);
	});
});
