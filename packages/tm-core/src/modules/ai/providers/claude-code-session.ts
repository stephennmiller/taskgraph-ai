/**
 * @fileoverview One headless Claude Code run: starts the user's own `claude`
 * and talks to it in JSON lines (`--input-format stream-json`).
 *
 *   -> control_request  initialize, naming the hooks to call back
 *   <- control_response
 *   -> user             the prompt
 *   <- control_request  hook_callback, before and after each file tool
 *   -> control_response the hook's decision
 *   <- assistant, user  the model's replies and its tools' results
 *   <- result           the answer, or why there is none
 *
 * The prompt is sent only once Claude Code has accepted the hooks, and a file
 * tool that returned a result without asking them ends the run: the hooks are
 * what keeps a call inside the project and out of secret files.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import type { Readable } from 'node:stream';

/**
 * The oldest Claude Code that takes a prompt as written (`client_composed`).
 * An older one attaches the file an `@path` in it names.
 */
export const MIN_CLAUDE_CODE_VERSION = '2.1.248';

type HookCallback = (input: any) => Promise<Record<string, unknown>>;

/** Hook callbacks by event, for tools matching `matcher` (`Read|Grep`) */
export type SessionHooks = Partial<
	Record<
		'PreToolUse' | 'PostToolUse',
		{ matcher: string; hooks: HookCallback[] }[]
	>
>;

export interface SessionOptions {
	executable: string;
	args: string[];
	prompt: string;
	env: NodeJS.ProcessEnv;
	cwd?: string;
	hooks?: SessionHooks;
	signal?: AbortSignal;
}

/** A line Claude Code wrote, as parsed JSON */
export type SessionMessage = Record<string, any>;

/** Why a run ended without a result */
export class ClaudeSessionError extends Error {
	constructor(
		message: string,
		readonly exitCode?: number | null,
		readonly stderr = '',
		options?: ErrorOptions
	) {
		super(message, options);
		this.name = 'ClaudeSessionError';
	}
}

/** How long Claude Code gets to exit after its answer, or after SIGTERM */
const EXIT_GRACE_MS = 5000;
/** Enough of stderr to explain a failure */
const STDERR_LIMIT = 10_000;
const INITIALIZE_ID = 'initialize';

/** Gives each callback an id to register, and runs them by it */
class HookRunner {
	private readonly callbacks = new Map<string, [string, HookCallback]>();
	private readonly matchers: [event: string, tools: string[]][] = [];
	/** `PreToolUse <tool use id>` for every hook that has answered */
	private readonly answered = new Set<string>();
	/** Names of the tools the model called, by tool use id */
	private readonly calls = new Map<string, string>();

	constructor(private readonly hooks: SessionHooks = {}) {}

	registration(): Record<string, unknown> {
		const registered: Record<string, unknown> = {};
		for (const [event, matchers] of Object.entries(this.hooks)) {
			registered[event] = matchers.map(({ matcher, hooks }) => {
				this.matchers.push([event, matcher.split('|')]);
				const hookCallbackIds = hooks.map((hook) => {
					const id = `hook_${this.callbacks.size}`;
					this.callbacks.set(id, [event, hook]);
					return id;
				});
				return { matcher, hookCallbackIds };
			});
		}
		return registered;
	}

	async run(request: SessionMessage): Promise<Record<string, unknown>> {
		const [event, hook] = this.callbacks.get(request.callback_id) ?? [];
		if (!hook) throw new Error(`Unknown hook ${request.callback_id}`);
		const output = await hook(request.input);
		const id = request.tool_use_id ?? request.input?.tool_use_id;
		this.answered.add(`${event} ${id}`);
		return output;
	}

	/** The tool whose result came back without its hooks being asked, if any */
	unchecked(message: SessionMessage): string | undefined {
		const content = message.message?.content;
		if (!Array.isArray(content)) return undefined;
		for (const block of content) {
			if (block.type === 'tool_use') this.calls.set(block.id, block.name);
			// An error result carries no file content, and a call refused before
			// it ran (bad arguments) never reaches the hooks
			if (block.type !== 'tool_result' || block.is_error === true) continue;
			const tool = this.calls.get(block.tool_use_id);
			if (!tool) {
				// Which hooks it needed can't be told, so it counts as unchecked
				if (this.matchers.length > 0) return 'an unnamed tool';
				continue;
			}
			const skipped = this.matchers.some(
				([event, tools]) =>
					tools.includes(tool) &&
					!this.answered.has(`${event} ${block.tool_use_id}`)
			);
			if (skipped) return tool;
		}
		return undefined;
	}
}

// This process can exit first (Ctrl-C, a crash); Claude Code mustn't go on alone
const running = new Set<ChildProcess>();
process.on('exit', () => {
	for (const child of running) child.kill('SIGKILL');
});

/** SIGTERM now, SIGKILL if it is still there after the grace period */
function stop(child: ChildProcess): void {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.kill('SIGTERM');
	const timer = setTimeout(() => child.kill('SIGKILL'), EXIT_GRACE_MS);
	child.once('exit', () => clearTimeout(timer));
}

/**
 * Run Claude Code on one prompt and yield what it writes, up to and including
 * its `result`. Leaving the loop early stops it.
 * @throws {ClaudeSessionError} When it can't start, or ends without a result
 */
export async function* runClaudeSession(
	options: SessionOptions
): AsyncGenerator<SessionMessage> {
	const { signal } = options;
	signal?.throwIfAborted();
	const hooks = new HookRunner(options.hooks);
	// Claude Code is a program of its own: this process's Node flags aren't for it
	const { NODE_OPTIONS: _nodeOptions, ...env } = options.env;
	const child = spawn(options.executable, options.args, {
		cwd: options.cwd,
		env,
		stdio: ['pipe', 'pipe', 'pipe'],
		windowsHide: true
	});

	let stderr = '';
	child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
		stderr = (stderr + chunk).slice(-STDERR_LIMIT);
	});
	// It may exit before reading everything; how it exited says why
	child.stdin.on('error', () => {});
	const exited = new Promise<{ code: number | null; error?: Error }>(
		(resolve) => {
			child.once('error', (error) => resolve({ code: null, error }));
			child.once('close', (code) => resolve({ code }));
		}
	);
	running.add(child);
	void exited.then(() => running.delete(child));
	const abort = () => {
		stop(child);
		// Ends the read loop below, even if Claude Code ignores the signal
		child.stdout.destroy();
	};
	signal?.addEventListener('abort', abort, { once: true });

	const send = (message: SessionMessage) =>
		child.stdin.write(`${JSON.stringify(message)}\n`);
	let finished = false;
	try {
		send({
			type: 'control_request',
			request_id: INITIALIZE_ID,
			request: { subtype: 'initialize', hooks: hooks.registration() }
		});

		for await (const line of linesOf(child.stdout)) {
			const message = parseLine(line);
			if (!message) continue;
			if (message.type === 'control_response') {
				const response = message.response ?? {};
				if (response.request_id !== INITIALIZE_ID) continue;
				if (response.subtype !== 'success') {
					throw new ClaudeSessionError(
						`Claude Code refused to start: ${response.error ?? 'no reason given'}`
					);
				}
				send({
					type: 'user',
					message: {
						role: 'user',
						content: [{ type: 'text', text: options.prompt }]
					},
					// Sent as written: otherwise Claude Code attaches the file an
					// `@path` in it names, without asking a hook
					client_composed: true,
					parent_tool_use_id: null,
					session_id: ''
				});
				continue;
			}
			if (message.type === 'control_request') {
				send(await answer(message, hooks));
				continue;
			}
			const unchecked = hooks.unchecked(message);
			if (unchecked) {
				throw new ClaudeSessionError(
					`Claude Code ran ${unchecked} without TaskGraph's file access check, so the call was stopped`
				);
			}
			finished = message.type === 'result';
			yield message;
			if (finished) return;
		}

		signal?.throwIfAborted();
		const { code, error } = await exited;
		signal?.throwIfAborted();
		if (error) throw error;
		throw new ClaudeSessionError(
			`Claude Code exited with code ${code} before answering`,
			code,
			stderr
		);
	} finally {
		signal?.removeEventListener('abort', abort);
		child.stdin.end();
		if (finished) {
			// It saves its session and exits once stdin closes
			const timer = setTimeout(() => stop(child), EXIT_GRACE_MS);
			child.once('exit', () => clearTimeout(timer));
			child.stdout.resume();
		} else {
			stop(child);
		}
	}
}

/** The stream's lines. Ends, rather than throws, when it is destroyed. */
async function* linesOf(stream: Readable): AsyncGenerator<string> {
	let rest = '';
	try {
		// Not destroyed on return, so Claude Code can still write as it exits
		for await (const chunk of stream
			.setEncoding('utf8')
			.iterator({ destroyOnReturn: false })) {
			const lines = (rest + chunk).split('\n');
			rest = lines.pop() ?? '';
			yield* lines;
		}
	} catch (error) {
		if (!stream.destroyed) throw error;
	}
	if (rest) yield rest;
}

/** One line of output; anything that isn't a JSON object is skipped */
function parseLine(line: string): SessionMessage | undefined {
	if (!line.startsWith('{')) return undefined;
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

/**
 * The reply to a request from Claude Code. Only hook callbacks are expected;
 * a permission question or anything else is refused.
 * @throws When a hook fails: Claude Code would treat an error as no objection
 */
async function answer(
	message: SessionMessage,
	hooks: HookRunner
): Promise<SessionMessage> {
	const { request_id, request } = message;
	const response =
		request?.subtype === 'hook_callback'
			? {
					subtype: 'success',
					request_id,
					response: await hooks.run(request)
				}
			: {
					subtype: 'error',
					request_id,
					error: `TaskGraph doesn't answer ${request?.subtype}`
				};
	return { type: 'control_response', response };
}
