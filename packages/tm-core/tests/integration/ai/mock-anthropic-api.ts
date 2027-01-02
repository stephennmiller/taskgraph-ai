/**
 * A stand-in for the Anthropic API on localhost, so a test can run the real
 * Claude Code with a scripted model: one reply per turn, and what the tools
 * sent back.
 */

import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What the model does in one turn: call tools, or answer with text */
export type Turn = string | { name: string; input: Record<string, unknown> }[];

/** A tool's result as the model would read it */
interface ToolResult {
	isError: boolean;
	text: string;
}

export interface MockApi {
	url: string;
	/** Results of the calls so far, in order */
	results: ToolResult[];
	/** Request bodies of the scripted conversation */
	requests: any[];
	close: () => Promise<void>;
}

async function bodyOf(request: IncomingMessage): Promise<any> {
	let text = '';
	for await (const chunk of request) text += chunk;
	return text ? JSON.parse(text) : {};
}

/** The reply as the API streams it */
function events(turn: Turn, id: number): [string, unknown][] {
	const blocks =
		typeof turn === 'string'
			? [
					{
						start: { type: 'text', text: '' },
						delta: { type: 'text_delta', text: turn }
					}
				]
			: turn.map(({ name, input }, i) => ({
					start: {
						type: 'tool_use',
						id: `toolu_${id}_${i}`,
						name,
						input: {}
					},
					delta: {
						type: 'input_json_delta',
						partial_json: JSON.stringify(input)
					}
				}));
	return [
		[
			'message_start',
			{
				message: {
					id: `msg_${id}`,
					type: 'message',
					role: 'assistant',
					model: 'mock',
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 1 }
				}
			}
		],
		...blocks.flatMap(({ start, delta }, index): [string, unknown][] => [
			['content_block_start', { index, content_block: start }],
			['content_block_delta', { index, delta }],
			['content_block_stop', { index }]
		]),
		[
			'message_delta',
			{
				delta: {
					stop_reason: typeof turn === 'string' ? 'end_turn' : 'tool_use',
					stop_sequence: null
				},
				usage: { output_tokens: 5 }
			}
		],
		['message_stop', {}]
	];
}

const textOf = (content: unknown): string =>
	typeof content === 'string'
		? content
		: ((content as { text?: string }[]) ?? [])
				.map((part) => part.text ?? '')
				.join('');

/** Start the API with a script; turns past its end answer `done` */
export async function startMockApi(script: Turn[]): Promise<MockApi> {
	const results: ToolResult[] = [];
	const requests: any[] = [];
	const server = createServer(async (request, response) => {
		const body = await bodyOf(request);
		// Claude Code makes calls of its own (a title, a token count)
		const scripted =
			request.url?.startsWith('/v1/messages?') && body.stream && body.tools;
		if (!scripted) {
			response.writeHead(404).end('{}');
			return;
		}
		const turn = script[requests.length] ?? 'done';
		requests.push(body);
		// Each request repeats the conversation so far
		results.length = 0;
		for (const block of body.messages.flatMap((m: any) => m.content)) {
			if (block.type !== 'tool_result') continue;
			results.push({
				isError: block.is_error === true,
				text: textOf(block.content)
			});
		}
		response.writeHead(200, { 'content-type': 'text/event-stream' });
		for (const [type, data] of events(turn, requests.length)) {
			response.write(
				`event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`
			);
		}
		response.end();
	});
	await new Promise<void>((resolve) =>
		server.listen(0, '127.0.0.1', () => resolve())
	);
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		results,
		requests,
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			})
	};
}
