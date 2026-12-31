import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ask = vi.hoisted(() => vi.fn());
vi.mock('inquirer', () => ({
	default: { createPromptModule: () => ask }
}));

import { confirmLoopTrust } from './loop.command.js';

const isTTY = [process.stdin, process.stdout].map(
	(stream) =>
		[stream, Object.getOwnPropertyDescriptor(stream, 'isTTY')] as const
);

beforeEach(() => {
	vi.spyOn(console, 'log').mockImplementation(() => {});
	for (const [stream] of isTTY)
		Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const [stream, was] of isTTY) {
		if (was) Object.defineProperty(stream, 'isTTY', was);
		else Reflect.deleteProperty(stream, 'isTTY');
	}
});

it("checks and remembers the approval for the run's own prompt file", async () => {
	const loop = { isTrusted: vi.fn(() => false), trust: vi.fn() };
	const run = { prompt: './fix.md', progressFile: 'notes.txt' };
	ask.mockResolvedValue({ yes: true });

	expect(await confirmLoopTrust(loop, undefined, run)).toBe(true);

	expect(loop.isTrusted).toHaveBeenCalledWith(run);
	expect(loop.trust).toHaveBeenCalledExactlyOnceWith(run);
});
