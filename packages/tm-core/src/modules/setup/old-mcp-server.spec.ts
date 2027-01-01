import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkOldMcpServer } from './old-mcp-server.js';

const npx = (...args: string[]) => ({ command: 'npx', args: ['-y', ...args] });

describe('checkOldMcpServer', () => {
	let root: string;
	let file: string;
	const write = (mcpServers: unknown) =>
		fs.writeFileSync(file, `${JSON.stringify({ mcpServers }, null, '\t')}\n`);

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-old-mcp-'));
		file = path.join(root, '.mcp.json');
		vi.stubEnv('PATH', root);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		fs.rmSync(root, { recursive: true, force: true });
	});

	it.each([
		['the latest package', npx('taskgraph-ai')],
		['a version without the server', npx('taskgraph-ai@0.65.0')],
		['npx by package flag', npx('--package=taskgraph-ai', 'taskgraph-mcp')],
		[
			'npx through cmd',
			{ command: 'cmd', args: ['/c', 'npx', '-y', 'taskgraph-ai@latest'] }
		],
		['a command that is not on PATH', { command: 'taskgraph-mcp' }],
		['a path that is gone', { command: '/nowhere/bin/taskgraph-mcp' }]
	])('fails an entry that starts %s', (_name, server) => {
		write({ tg: server });

		expect(checkOldMcpServer(root, false)).toEqual([
			{
				name: 'mcp-server',
				status: 'fail',
				problem: 'removed',
				detail: 'tg'
			}
		]);
	});

	it.each([
		['a version that has the server', npx('taskgraph-ai@0.64.20')],
		['a range that may have it', npx('taskgraph-ai@^0.64.0')],
		[
			'a pinned version by package flag',
			npx('-p', 'taskgraph-ai@0.64.20', 'taskgraph-mcp')
		],
		['another tool, given our name', npx('some-tool', 'taskgraph-ai')],
		['a container', { command: 'docker', args: ['run', 'taskgraph-ai'] }],
		['another package', npx('some-taskgraph-ai-thing')],
		[
			'a path with a variable',
			{ command: '$'.concat('{HOME}/bin/taskgraph-mcp') }
		],
		['a remote server', { type: 'http', url: 'https://example.com/mcp' }],
		['nothing', null]
	])('leaves an entry that starts %s', (_name, server) => {
		write({ tg: server });

		expect(checkOldMcpServer(root, true)).toEqual([]);
	});

	it('leaves taskgraph-mcp alone while an older install still has it', () => {
		fs.writeFileSync(path.join(root, 'taskgraph-mcp'), '', { mode: 0o755 });
		write({ tg: { command: 'taskgraph-mcp' } });

		expect(checkOldMcpServer(root, false)).toEqual([]);
	});

	it.each([
		['0.64.20', 0],
		['0.65.0', 1]
	])('goes by the copy npx finds in a folder above: %s', (version, found) => {
		const installed = path.join(root, 'node_modules', 'taskgraph-ai');
		fs.mkdirSync(installed, { recursive: true });
		fs.writeFileSync(
			path.join(installed, 'package.json'),
			JSON.stringify({ version })
		);
		const project = path.join(root, 'packages', 'api');
		fs.mkdirSync(project, { recursive: true });
		write({ tg: npx('taskgraph-ai') });
		fs.renameSync(file, path.join(project, '.mcp.json'));

		expect(checkOldMcpServer(project, false)).toHaveLength(found);
	});

	it('reads a relative path from the project, not the current folder', () => {
		fs.writeFileSync(path.join(root, 'taskgraph-mcp'), '');
		write({ tg: { command: './taskgraph-mcp' } });

		expect(checkOldMcpServer(root, false)).toEqual([]);
	});

	it('takes only the dead entry out, in the same layout', () => {
		const other = { command: 'other', args: ['x'] };
		write({ 'taskgraph-ai': npx('taskgraph-ai'), other });

		expect(checkOldMcpServer(root, true)).toEqual([
			{
				name: 'mcp-server',
				status: 'pass',
				fixed: true,
				detail: 'taskgraph-ai'
			}
		]);
		expect(fs.readFileSync(file, 'utf8')).toBe(
			`${JSON.stringify({ mcpServers: { other } }, null, '\t')}\n`
		);
		expect(checkOldMcpServer(root, false)).toEqual([]);
	});

	it.skipIf(process.platform === 'win32')(
		'writes nothing through a link, and says so',
		() => {
			const target = path.join(root, 'elsewhere.json');
			write({ tg: npx('taskgraph-ai') });
			fs.renameSync(file, target);
			fs.symlinkSync(target, file);
			const before = fs.readFileSync(target, 'utf8');

			expect(checkOldMcpServer(root, true)[0]).toMatchObject({
				status: 'fail',
				repairError: expect.any(String)
			});
			expect(fs.readFileSync(target, 'utf8')).toBe(before);
		}
	);

	it('skips a missing or broken .mcp.json', () => {
		expect(checkOldMcpServer(root, true)).toEqual([]);
		fs.writeFileSync(file, '{broken');
		expect(checkOldMcpServer(root, true)).toEqual([]);
	});
});
