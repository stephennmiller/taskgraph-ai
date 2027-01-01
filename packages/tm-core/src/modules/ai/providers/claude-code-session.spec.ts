import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	ClaudeSessionError,
	runClaudeSession,
	type SessionHooks,
	type SessionMessage
} from './claude-code-session.js';

/**
 * A Claude Code that does what each test's script says. `on(type, fn)` handles
 * a message on stdin; `say` writes one.
 */
const PRELUDE = `
const lines = require('node:readline').createInterface({ input: process.stdin });
const handlers = {};
const on = (type, fn) => { handlers[type] = fn; };
const say = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const accept = (m) => say({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id } });
const ask = (id, tool_use_id, input = {}) => say({ type: 'control_request', request_id: 'r-' + tool_use_id,
	request: { subtype: 'hook_callback', callback_id: id, tool_use_id, input } });
const call = (id, name) => say({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name }] } });
const result = (tool_use_id, is_error) => say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id, is_error, content: 'x' }] } });
const done = (text = 'ok') => say({ type: 'result', subtype: 'success', result: text });
on('control_request', accept);
lines.on('line', (line) => { const m = JSON.parse(line); handlers[m.type]?.(m); });
lines.on('close', () => process.exit(0));
`;

describe('runClaudeSession', () => {
	let dir: string;
	let count = 0;

	beforeAll(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cc-')));
	});
	afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

	function start(
		script: string,
		options: { hooks?: SessionHooks; signal?: AbortSignal } = {}
	) {
		const file = path.join(dir, `claude-${count++}.cjs`);
		fs.writeFileSync(file, PRELUDE + script);
		return runClaudeSession({
			executable: process.execPath,
			args: [file],
			prompt: 'Plan it',
			env: { ...process.env, NODE_OPTIONS: '--no-such-flag' },
			cwd: dir,
			...options
		});
	}

	async function collect(session: AsyncGenerator<SessionMessage>) {
		const messages: SessionMessage[] = [];
		for await (const message of session) messages.push(message);
		return messages;
	}

	const guard = (output: object = {}) => {
		const hook = vi.fn(async () => output as Record<string, unknown>);
		const hooks: SessionHooks = {
			PreToolUse: [{ matcher: 'Read|Grep', hooks: [hook] }]
		};
		return { hook, hooks };
	};

	it('sends the prompt after Claude Code accepts the hooks', async () => {
		const { hooks } = guard();
		const messages = await collect(
			start(
				`const seen = [];
				on('control_request', (m) => { seen.push(m.request); setTimeout(() => { seen.push('accepted'); accept(m); }, 50); });
				on('user', (m) => { seen.push(m.message.content[0].text); done(JSON.stringify(seen)); });`,
				{ hooks }
			)
		);

		expect(JSON.parse(messages[0].result)).toEqual([
			{
				subtype: 'initialize',
				hooks: {
					PreToolUse: [{ matcher: 'Read|Grep', hookCallbackIds: ['hook_0'] }]
				}
			},
			'accepted',
			'Plan it'
		]);
	});

	it('never sends the prompt when the hooks are refused', async () => {
		const session = start(`
			on('control_request', (m) => say({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'no hooks here' } }));
			on('user', () => done());`);

		await expect(collect(session)).rejects.toThrow('no hooks here');
	});

	it("answers a tool call with its hook's decision", async () => {
		const { hook, hooks } = guard({ decision: 'deny' });
		const messages = await collect(
			start(
				`on('user', () => { call('t1', 'Read'); ask('hook_0', 't1', { tool_name: 'Read' }); });
				on('control_response', (m) => { result('t1', true); done(JSON.stringify(m.response)); });`,
				{ hooks }
			)
		);

		expect(hook).toHaveBeenCalledWith({ tool_name: 'Read' });
		expect(JSON.parse(messages.at(-1)?.result)).toEqual({
			subtype: 'success',
			request_id: 'r-t1',
			response: { decision: 'deny' }
		});
	});

	it('stops when a guarded tool returns a result unchecked', async () => {
		const { hooks } = guard();
		const messages: SessionMessage[] = [];
		const session = start(
			`on('user', () => { call('t1', 'Read'); result('t1'); done(); });`,
			{ hooks }
		);

		await expect(async () => {
			for await (const message of session) messages.push(message);
		}).rejects.toThrow(/Read without TaskGraph's file access check/);
		expect(messages.map(({ type }) => type)).toEqual(['assistant']);
	});

	it('stops when a result comes back for a call it never saw', async () => {
		const script = `on('user', () => { result('t1'); done(); });`;

		await expect(
			collect(start(script, { hooks: guard().hooks }))
		).rejects.toThrow(/an unnamed tool without/);
		// With nothing to check, nothing was skipped
		expect(await collect(start(script))).toHaveLength(2);
	});

	it('checks each event of a tool, and leaves other tools alone', async () => {
		const { hooks } = guard();
		hooks.PostToolUse = [{ matcher: 'Grep', hooks: [async () => ({})] }];

		await collect(
			start(
				`on('user', () => { call('t0', 'Glob'); result('t0'); call('t1', 'Read'); ask('hook_0', 't1'); });
				on('control_response', () => { result('t1'); done(); });`,
				{ hooks }
			)
		);
		await expect(
			collect(
				start(
					`on('user', () => { call('t1', 'Grep'); ask('hook_0', 't1'); });
					on('control_response', () => { result('t1'); done(); });`,
					{ hooks }
				)
			)
		).rejects.toThrow(/Grep without/);
	});

	// Claude Code takes an error for an answer as no objection
	it('stops when a hook fails or is unknown', async () => {
		const hooks: SessionHooks = {
			PreToolUse: [
				{
					matcher: 'Read',
					hooks: [
						async () => {
							throw new Error('guard broke');
						}
					]
				}
			]
		};
		const asking = (id: string) =>
			collect(start(`on('user', () => ask('${id}', 't1'));`, { hooks }));

		await expect(asking('hook_0')).rejects.toThrow('guard broke');
		await expect(asking('hook_9')).rejects.toThrow('Unknown hook hook_9');
	});

	it('refuses anything else it is asked', async () => {
		const messages = await collect(
			start(`
				on('user', () => say({ type: 'control_request', request_id: 'p', request: { subtype: 'can_use_tool' } }));
				on('control_response', (m) => done(m.response.subtype));`)
		);
		expect(messages[0].result).toBe('error');
	});

	it('reports how Claude Code exited', async () => {
		const error = await collect(
			start(`console.error('unknown option --x'); process.exit(3);`)
		).catch((e) => e);

		expect(error).toBeInstanceOf(ClaudeSessionError);
		expect(error).toMatchObject({
			exitCode: 3,
			stderr: expect.stringContaining('unknown option --x')
		});
	});

	it('passes on that there is no such program', async () => {
		const session = runClaudeSession({
			executable: path.join(dir, 'nothing', 'claude'),
			args: [],
			prompt: '',
			env: {}
		});
		await expect(collect(session)).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it('stops Claude Code when aborted', async () => {
		const controller = new AbortController();
		const session = start(
			`on('user', () => say({ type: 'system', pid: process.pid }));`,
			{ signal: controller.signal }
		);
		const { value } = await session.next();
		const reason = new Error('cancelled');
		controller.abort(reason);

		await expect(session.next()).rejects.toBe(reason);
		await vi.waitFor(() => expect(() => process.kill(value.pid, 0)).toThrow());
	});

	it('reads characters split across chunks, and skips what is not JSON', async () => {
		const messages = await collect(
			start(`on('user', () => {
				const line = Buffer.from('warning\\n' + JSON.stringify({ type: 'result', result: 'né' }) + '\\n');
				const cut = line.indexOf(0xc3) + 1;
				process.stdout.write(line.subarray(0, cut));
				setTimeout(() => process.stdout.write(line.subarray(cut)), 30);
			});`)
		);
		expect(messages).toEqual([{ type: 'result', result: 'né' }]);
	});
});
