/**
 * @fileoverview Claude Code as a language model for the `ai` package: turns a
 * call into one headless run (claude-code-session.ts), and its result into an
 * answer or an error the AI service can read. `ai` itself loads only for an
 * error: imported here, every command would pay for it at startup (#248).
 */

import type { LanguageModel } from 'ai';
import { satisfiesMinimum } from '../../setup/version-range.js';
import { ProviderError } from './base-provider.js';
import {
	ClaudeSessionError,
	MIN_CLAUDE_CODE_VERSION,
	runClaudeSession,
	type SessionHooks,
	type SessionMessage
} from './claude-code-session.js';

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>;
type CallOptions = Parameters<Model['doGenerate']>[0];
type GenerateResult = Awaited<ReturnType<Model['doGenerate']>>;
type StreamResult = Awaited<ReturnType<Model['doStream']>>;
type StreamPart =
	StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never;

/** How a role's calls run Claude Code. Every field but these is fixed here. */
export interface ClaudeCodeModelSettings {
	executable: string;
	env: NodeJS.ProcessEnv;
	/** The only tools the session has, all allowed without asking */
	tools: string[];
	/** Tools the user's config takes away from that list */
	disallowedTools?: string[];
	maxTurns: number;
	cwd?: string;
	hooks?: SessionHooks;
}

/** The command line for a call: no settings files, MCP servers or prompts */
function sessionArgs(
	modelId: string,
	settings: ClaudeCodeModelSettings,
	schema: unknown
): string[] {
	const tools = settings.tools.join(',');
	return [
		'-p',
		'--input-format=stream-json',
		'--output-format=stream-json',
		'--verbose',
		`--model=${modelId}`,
		`--max-turns=${settings.maxTurns}`,
		`--tools=${tools}`,
		...(tools ? [`--allowedTools=${tools}`] : []),
		...(settings.disallowedTools?.length
			? [`--disallowedTools=${settings.disallowedTools.join(',')}`]
			: []),
		// Plan mode: the session can read and research but never edit or run
		// anything, and anything not listed is denied instead of prompting
		'--permission-mode=plan',
		// No user, project or local settings: a repo's hooks, CLAUDE.md,
		// permission rules and MCP servers never run inside TaskGraph's calls
		'--setting-sources=',
		'--strict-mcp-config',
		...(schema ? [`--json-schema=${JSON.stringify(schema)}`] : [])
	];
}

/** The conversation as one prompt, system text first */
function promptText(prompt: CallOptions['prompt']): string {
	return prompt
		.map((message) => {
			if (message.role === 'system') return message.content;
			const text = message.content
				.map((part) => (part.type === 'text' ? part.text : ''))
				.filter(Boolean)
				.join('\n');
			return message.role === 'user' ? `Human: ${text}` : `Assistant: ${text}`;
		})
		.join('\n\n');
}

/** @param version - Its version, when it got as far as saying so */
function tooOld(version = ''): ProviderError {
	return new ProviderError(
		`${`Claude Code ${version}`.trim()} is too old; TaskGraph needs ${MIN_CLAUDE_CODE_VERSION} or later`
	);
}

/** The last lines of stderr, for an error message */
function stderrTail(stderr: string): string {
	return stderr
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(-5)
		.join('; ');
}

/** Errors for the account, not the call: sign-in text Claude Code writes */
const SIGN_IN_ERROR =
	/not logged in|please run \/login|claude auth login|invalid api key|oauth token|authentication[ _]error|failed to authenticate|unauthorized/i;

/**
 * An error the AI service reads: LoadAPIKeyError for a sign-in problem, else
 * APICallError with `data.errorKind` (Claude Code's own name for the failure,
 * such as `rate_limit` or `billing_error`), retryable when a retry may help.
 */
async function callError(
	message: string,
	errorKind?: string,
	cause?: unknown
): Promise<Error> {
	const { APICallError, LoadAPIKeyError } = await import('ai');
	if (
		errorKind === 'authentication_failed' ||
		errorKind === 'oauth_org_not_allowed' ||
		(errorKind !== 'billing_error' &&
			errorKind !== 'account_on_hold' &&
			SIGN_IN_ERROR.test(message))
	) {
		return new LoadAPIKeyError({ message });
	}
	return new APICallError({
		message,
		url: 'claude',
		requestBodyValues: {},
		cause,
		isRetryable:
			errorKind === 'overloaded' ||
			errorKind === 'rate_limit' ||
			/overloaded|timed out|timeout/i.test(message),
		data: { errorKind }
	});
}

/** A run that ended without a result, in the same terms */
async function sessionError(error: unknown): Promise<unknown> {
	if (!(error instanceof ClaudeSessionError)) {
		const { code, message } = error as NodeJS.ErrnoException;
		// Spawn errors (ENOENT, EACCES); an abort passes through as it is
		return code && typeof code === 'string'
			? callError(`Couldn't start Claude Code: ${message}`, code, error)
			: error;
	}
	if (/unknown option/i.test(error.stderr)) return tooOld();
	const tail = stderrTail(error.stderr);
	return callError(
		tail ? `${error.message}: ${tail}` : error.message,
		undefined,
		error
	);
}

/** The JSON in a prose reply: from its first `{` to its last `}` */
function jsonIn(text: string): string | undefined {
	const start = text.indexOf('{');
	return start === -1
		? undefined
		: text.slice(start, Math.max(text.lastIndexOf('}') + 1, start + 1));
}

/** The result's own error, or null when it has an answer */
async function resultError(
	result: SessionMessage,
	errorKind?: string
): Promise<Error | null> {
	if (result.subtype === 'success' && result.is_error !== true) return null;
	const errors = Array.isArray(result.errors)
		? result.errors.filter((e: unknown) => typeof e === 'string').join('; ')
		: '';
	const message =
		(typeof result.result === 'string' && result.result) ||
		errors ||
		{
			error_max_turns: 'Reached maximum number of turns',
			error_max_structured_output_retries:
				"The model couldn't produce a reply that matches the schema"
		}[result.subtype as string] ||
		`Claude Code returned an error (${result.subtype})`;
	return callError(message, errorKind);
}

function usageOf(result: SessionMessage): GenerateResult['usage'] {
	const usage = result.usage ?? {};
	const noCache = usage.input_tokens ?? 0;
	const cacheRead = usage.cache_read_input_tokens ?? 0;
	const cacheWrite = usage.cache_creation_input_tokens ?? 0;
	return {
		inputTokens: {
			total: noCache + cacheRead + cacheWrite,
			noCache,
			cacheRead,
			cacheWrite
		},
		outputTokens: {
			total: usage.output_tokens ?? 0,
			text: undefined,
			reasoning: undefined
		}
	};
}

async function generate(
	modelId: string,
	settings: ClaudeCodeModelSettings,
	options: CallOptions
): Promise<GenerateResult> {
	const schema =
		options.responseFormat?.type === 'json'
			? options.responseFormat.schema
			: undefined;
	let text = '';
	let errorKind: string | undefined;
	let result: SessionMessage | undefined;
	try {
		for await (const message of runClaudeSession({
			executable: settings.executable,
			args: sessionArgs(modelId, settings, schema),
			prompt: promptText(options.prompt),
			env: settings.env,
			cwd: settings.cwd,
			hooks: settings.hooks,
			signal: options.abortSignal
		})) {
			if (message.type === 'result') result = message;
			// Before the model's first reply, so before any tool runs
			const version = message.claude_code_version;
			if (
				typeof version === 'string' &&
				!satisfiesMinimum(version, `>=${MIN_CLAUDE_CODE_VERSION}`)
			) {
				throw tooOld(version);
			}
			if (message.type !== 'assistant') continue;
			if (typeof message.error === 'string') errorKind = message.error;
			for (const block of message.message?.content ?? []) {
				if (block.type === 'text') text += block.text;
			}
		}
	} catch (error) {
		throw await sessionError(error);
	}
	if (!result) throw await callError('Claude Code ended without a result');
	const failed = await resultError(result, errorKind);
	if (failed) throw failed;

	if (result.structured_output !== undefined) {
		text = JSON.stringify(result.structured_output);
	} else if (schema) {
		// The model answered in prose: the JSON in it, which the caller checks
		// (its last turn's, if that has any)
		const json = jsonIn(result.result ?? '') ?? jsonIn(text);
		if (json === undefined) {
			throw await callError(
				'Claude Code replied without the JSON it was asked for'
			);
		}
		text = json;
	}
	return {
		content: [{ type: 'text', text: text || (result.result ?? '') }],
		finishReason: {
			unified: result.stop_reason === 'max_tokens' ? 'length' : 'stop',
			raw: result.stop_reason ?? undefined
		},
		usage: usageOf(result),
		warnings: []
	};
}

/** The models of one client, by id (`opus`, `sonnet`, `haiku`) */
export function createClaudeCodeModels(settings: ClaudeCodeModelSettings) {
	return (modelId: string): Model => ({
		specificationVersion: 'v4',
		provider: 'claude-code',
		modelId,
		supportedUrls: {},
		doGenerate: (options) => generate(modelId, settings, options),
		// Claude Code checks a structured reply against the schema before it
		// reports one, so there is nothing to pass on until the end
		doStream: async (options) => ({
			stream: new ReadableStream<StreamPart>({
				async start(controller) {
					controller.enqueue({ type: 'stream-start', warnings: [] });
					try {
						const reply = await generate(modelId, settings, options);
						const delta = reply.content
							.map((part) => (part.type === 'text' ? part.text : ''))
							.join('');
						controller.enqueue({ type: 'text-start', id: '0' });
						controller.enqueue({ type: 'text-delta', id: '0', delta });
						controller.enqueue({ type: 'text-end', id: '0' });
						controller.enqueue({
							type: 'finish',
							finishReason: reply.finishReason,
							usage: reply.usage
						});
					} catch (error) {
						controller.enqueue({ type: 'error', error });
					}
					controller.close();
				}
			})
		})
	});
}
