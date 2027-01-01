import { APICallError, generateText, LoadAPIKeyError, streamText } from 'ai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createClaudeCodeModels } from './claude-code-model.js';
import {
	ClaudeSessionError,
	runClaudeSession,
	type SessionMessage
} from './claude-code-session.js';

vi.mock('./claude-code-session.js', async (original) => ({
	...(await original<typeof import('./claude-code-session.js')>()),
	runClaudeSession: vi.fn()
}));
const session = vi.mocked(runClaudeSession);

/** What Claude Code writes in the next run; an Error ends it */
function reply(...messages: (SessionMessage | Error)[]) {
	session.mockImplementationOnce(async function* () {
		for (const message of messages) {
			if (message instanceof Error) throw message;
			yield message;
		}
	});
}
const says = (text: string, error?: string): SessionMessage => ({
	type: 'assistant',
	error,
	message: { content: [{ type: 'text', text }] }
});
const success = (fields: object = {}): SessionMessage => ({
	type: 'result',
	subtype: 'success',
	is_error: false,
	...fields
});
const failure = (fields: object): SessionMessage => ({
	...success({ is_error: true }),
	...fields
});

const settings = {
	executable: '/bin/claude',
	env: {},
	tools: ['Read', 'Grep'],
	maxTurns: 6
};
const schema = { type: 'object' as const, properties: {} };
const generate = async (json = false, overrides = {}) =>
	createClaudeCodeModels({ ...settings, ...overrides })('sonnet').doGenerate({
		prompt: [
			{ role: 'system', content: 'You plan.' },
			{ role: 'user', content: [{ type: 'text', text: 'Plan it' }] }
		],
		...(json && { responseFormat: { type: 'json', schema } })
	});
const args = () => session.mock.calls.at(-1)?.[0].args ?? [];

describe('createClaudeCodeModels', () => {
	beforeEach(() => {
		session.mockReset();
	});

	it('locks the session down, whatever the settings', async () => {
		reply(success({ result: 'ok' }));
		await generate();

		expect(args()).toEqual([
			'-p',
			'--input-format=stream-json',
			'--output-format=stream-json',
			'--verbose',
			'--model=sonnet',
			'--max-turns=6',
			'--tools=Read,Grep',
			'--allowedTools=Read,Grep',
			'--permission-mode=plan',
			'--setting-sources=',
			'--strict-mcp-config'
		]);
	});

	it('passes no tools as an empty list, and takes away disallowed ones', async () => {
		reply(success({ result: 'ok' }));
		await generate(false, { tools: [], disallowedTools: ['Grep', 'Glob'] });

		expect(args()).toContain('--tools=');
		expect(args()).toContain('--disallowedTools=Grep,Glob');
		expect(args().join(' ')).not.toContain('--allowedTools');
	});

	it('sends the conversation as one prompt', async () => {
		reply(success({ result: 'ok' }));
		await generate();
		expect(session.mock.calls[0][0].prompt).toBe('You plan.\n\nHuman: Plan it');
	});

	it('returns the text and usage', async () => {
		reply(
			says('Hel'),
			says('lo'),
			success({
				usage: {
					input_tokens: 1,
					cache_creation_input_tokens: 20,
					cache_read_input_tokens: 300,
					output_tokens: 7
				}
			})
		);

		expect(await generate()).toMatchObject({
			content: [{ type: 'text', text: 'Hello' }],
			finishReason: { unified: 'stop' },
			usage: {
				inputTokens: {
					total: 321,
					noCache: 1,
					cacheRead: 300,
					cacheWrite: 20
				},
				outputTokens: { total: 7 }
			}
		});
	});

	it('asks for the schema, and returns the structured output', async () => {
		reply(says('thinking'), success({ structured_output: { a: 1 } }));
		const result = await generate(true);

		expect(args()).toContain(`--json-schema=${JSON.stringify(schema)}`);
		expect(result.content).toEqual([{ type: 'text', text: '{"a":1}' }]);
	});

	it('finds the JSON in a prose reply, or says there is none', async () => {
		reply(says('Here: ```{"a": 1,}``` Enjoy'), success());
		expect((await generate(true)).content).toEqual([
			{ type: 'text', text: '{"a": 1,}' }
		]);

		reply(
			says('Reading {app}'),
			says('{"b":2}'),
			success({ result: '{"b":2}' })
		);
		expect((await generate(true)).content).toEqual([
			{ type: 'text', text: '{"b":2}' }
		]);

		reply(says('I have a question'), success());
		await expect(generate(true)).rejects.toThrow(/without the JSON/);
	});

	it.each([
		['Not logged in · Please run /login', undefined],
		['Something', 'authentication_failed'],
		['Something', 'oauth_org_not_allowed']
	])('reports a sign-in problem as one: %s %s', async (result, kind) => {
		reply(says(result, kind), failure({ result }));
		const error = await generate().catch((e: unknown) => e);
		expect(LoadAPIKeyError.isInstance(error)).toBe(true);
		expect(error).toMatchObject({ message: result });
	});

	it.each([
		['billing_error', false],
		['account_on_hold', false],
		['model_not_found', false],
		['rate_limit', true],
		['overloaded', true]
	])('names a %s failure; retryable: %s', async (kind, isRetryable) => {
		reply(says('Oops', kind), failure({ result: 'Oops' }));
		const error = await generate().catch((e: unknown) => e);
		expect(APICallError.isInstance(error)).toBe(true);
		expect(error).toMatchObject({ isRetryable, data: { errorKind: kind } });
	});

	it('says why a run without an answer stopped', async () => {
		reply(failure({ subtype: 'error_max_turns' }));
		await expect(generate()).rejects.toThrow('Reached maximum number of turns');

		reply(failure({ subtype: 'error_during_execution', errors: ['a', 'b'] }));
		await expect(generate()).rejects.toThrow('a; b');
	});

	it('explains a Claude Code that exits early', async () => {
		reply(new ClaudeSessionError('Exited with code 1', 1, 'line\nno disk\n'));
		await expect(generate()).rejects.toThrow(
			'Exited with code 1: line; no disk'
		);

		reply(Object.assign(new Error('spawn claude EACCES'), { code: 'EACCES' }));
		await expect(generate()).rejects.toThrow(/Couldn't start Claude Code/);
	});

	it('refuses a Claude Code that cannot filter what Grep finds', async () => {
		const init = (claude_code_version: string) => ({
			type: 'system',
			subtype: 'init',
			claude_code_version
		});
		reply(init('2.1.247'), success({ result: 'ok' }));
		await expect(generate()).rejects.toThrow(
			'Claude Code 2.1.247 is too old; TaskGraph needs 2.1.248 or later'
		);

		reply(new ClaudeSessionError('x', 1, "error: unknown option '--tools='"));
		await expect(generate()).rejects.toThrow(/^Claude Code is too old/);

		reply(init('2.1.248'), success({ result: 'ok' }));
		await generate();
	});

	it('passes an abort through as it is', async () => {
		const reason = new DOMException('stopped', 'AbortError');
		reply(reason as unknown as Error);
		await expect(generate()).rejects.toBe(reason);
	});

	it('works with the ai package, whole and streamed', async () => {
		const model = createClaudeCodeModels(settings)('sonnet');
		reply(says('Hello'), success());
		expect((await generateText({ model, prompt: 'Hi' })).text).toBe('Hello');

		reply(says('Hello'), success());
		expect(await streamText({ model, prompt: 'Hi' }).text).toBe('Hello');

		reply(failure({ result: 'broke' }));
		const errors: unknown[] = [];
		const stream = streamText({
			model,
			prompt: 'Hi',
			onError: ({ error }) => void errors.push(error)
		});
		await stream.consumeStream();
		expect(errors).toEqual([expect.objectContaining({ message: 'broke' })]);
	});
});
