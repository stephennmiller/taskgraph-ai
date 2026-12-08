import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { format } = vi.hoisted(() => ({ format: vi.fn() }));
vi.mock('@tm/core', async (importOriginal) => ({
	...(await importOriginal<typeof import('@tm/core')>()),
	formatTasksFile: format
}));

import { FormatCommand } from './format.command.js';

const root = path.resolve('/project');
const file = path.join(root, '.taskgraph', 'tasks', 'tasks.json');
const shown = path.join('.taskgraph', 'tasks', 'tasks.json');

const run = (...args: string[]) =>
	new FormatCommand().parseAsync([...args, '--project', root], {
		from: 'user'
	});

describe('taskgraph format', () => {
	let log: ReturnType<typeof vi.spyOn>;
	let error: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.clearAllMocks();
		process.exitCode = undefined;
		log = vi.spyOn(console, 'log').mockImplementation(() => {});
		error = vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	it('--check exits 1 and names the file when it would change', async () => {
		format.mockResolvedValue({ path: file, changed: true });

		await run('--check');

		expect(format).toHaveBeenCalledWith(root, true);
		expect(process.exitCode).toBe(1);
		const printed = String(error.mock.calls[0][0]);
		expect(printed).toContain(`${shown} isn't in the current layout`);
		expect(printed).toContain('taskgraph format');
	});

	it('--check exits 0 when the file is already in the current layout', async () => {
		format.mockResolvedValue({ path: file, changed: false });

		await run('--check');

		expect(process.exitCode).toBeUndefined();
		expect(String(log.mock.calls[0][0])).toContain(
			`${shown} is already in the current layout`
		);
	});

	it('says it rewrote the file and exits 0', async () => {
		format.mockResolvedValue({ path: file, changed: true });

		await run();

		expect(format).toHaveBeenCalledWith(root, undefined);
		expect(process.exitCode).toBeUndefined();
		expect(String(log.mock.calls[0][0])).toContain(
			`Rewrote ${shown} in the current layout`
		);
	});

	it('exits 1 when tm-core throws', async () => {
		format.mockRejectedValue(new Error('There is no tasks file'));

		await run();

		expect(process.exitCode).toBe(1);
		expect(error).toHaveBeenCalled();
	});
});
