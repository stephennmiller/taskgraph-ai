/**
 * @fileoverview The MCP bins (taskgraph-mcp, taskgraph-ai) answer --version
 * and --help and exit instead of starting the server (#1184).
 *
 * Needs the build (`npm run build`).
 *
 * @integration
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../..');
const serverBin = path.join(repoRoot, 'dist', 'mcp-server.js');
const { version } = JSON.parse(
	fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
);

// stdin stays open, so a server that started would hit the timeout
const run = (flag: string) =>
	spawnSync(process.execPath, [serverBin, flag], {
		encoding: 'utf8',
		timeout: 10000
	});

describe('MCP server flags', () => {
	it.each(['--version', '-v'])('%s prints the version and exits 0', (flag) => {
		const result = run(flag);

		expect(result.status).toBe(0);
		expect(result.stdout).toBe(`${version}\n`);
		expect(result.stderr).not.toContain('MCP Server starting');
	});

	it.each(['--help', '-h'])(
		'%s says it is the MCP server and exits 0',
		(flag) => {
			const result = run(flag);

			expect(result.status).toBe(0);
			expect(result.stdout).toContain('TaskGraph MCP server');
			expect(result.stdout).toContain('For the CLI, run taskgraph');
		}
	);
});
