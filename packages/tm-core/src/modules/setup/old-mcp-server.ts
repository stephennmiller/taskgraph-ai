/**
 * @fileoverview A leftover `.mcp.json` entry for the MCP server TaskGraph no
 * longer ships (gone since 0.65.0). Claude Code starts every entry, so one
 * left behind shows as a failed server in each session.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseJson } from '../../common/utils/parse-json.js';
import { findOnPath } from '../git/merge-driver/merge-driver-files.js';
import { writeProjectFile } from '../storage/adapters/file-storage/file-operations.js';
import type { DoctorCheck } from './doctor.js';
import { satisfiesMinimum } from './version-range.js';

const MCP_FILE = '.mcp.json';
const FIRST_WITHOUT = '>=0.65.0';
const RUNNER =
	/^(?:.*[\\/])?(?:npx|bunx|pnpx|pnpm|yarn|npm|bun)(?:\.(?:cmd|exe))?$/i;
/** The package, with the version after the `@` */
const PACKAGE = /^taskgraph-ai(?:@(.+))?$/;
const BIN = /^(?:.*[\\/])?taskgraph-mcp(?:\.(?:cmd|exe))?$/i;

/** The package `npx -y x`, `npx -p x bin` or `pnpm dlx x` runs; undefined for another command */
function runnerPackage(words: string[]): string | undefined {
	const runner = words.findIndex((word) => RUNNER.test(word));
	if (runner < 0) return undefined;
	const args = words.slice(runner + 1);
	const flag = args.findIndex((arg) => /^(?:--package|-p)(?:=|$)/.test(arg));
	if (flag >= 0) return args[flag].split('=')[1] ?? args[flag + 1];
	return args.find((arg) => !/^(?:-.*|dlx|exec|x)$/.test(arg));
}

/** The version `npx taskgraph-ai` runs from `root`: the nearest node_modules' copy, if any */
function installedVersion(root: string): string | undefined {
	for (let dir = root; ; dir = path.dirname(dir)) {
		const manifest = path.join(dir, 'node_modules/taskgraph-ai/package.json');
		try {
			return String(JSON.parse(fs.readFileSync(manifest, 'utf8')).version);
		} catch {
			// not in this folder
		}
		if (path.dirname(dir) === dir) return undefined;
	}
}

/**
 * Whether an entry can only start a TaskGraph without the server. One pinned
 * to a version that still had it, or to a range, a path or a local install
 * that may, is left.
 */
function startsNothing(root: string, server: unknown): boolean {
	const { command, args } = (server ?? {}) as Record<string, unknown>;
	const words = [command, ...(Array.isArray(args) ? args : [])].filter(
		(word): word is string => typeof word === 'string'
	);
	const spec = PACKAGE.exec(runnerPackage(words) ?? '');
	if (spec) {
		const version = spec[1];
		if (version === undefined) {
			const installed = installedVersion(root);
			return !installed || satisfiesMinimum(installed, FIRST_WITHOUT);
		}
		return /^\d+\.\d+\.\d+/.test(version)
			? satisfiesMinimum(version, FIRST_WITHOUT)
			: version === 'latest' || version === 'next';
	}
	const bin = words[0];
	if (bin === undefined || !BIN.test(bin)) return false;
	// Claude Code fills in `${HOME}`; what it gives isn't known here
	if (bin.includes('${')) return false;
	return /[\\/]/.test(bin)
		? !fs.existsSync(path.resolve(root, bin))
		: findOnPath(bin) === null;
}

/**
 * The `mcp-server` check, or none when `.mcp.json` has no such entry. `fix`
 * takes the entries out and leaves the other servers.
 */
export function checkOldMcpServer(root: string, fix: boolean): DoctorCheck[] {
	const file = path.join(root, MCP_FILE);
	let text: string;
	let config: { mcpServers?: Record<string, unknown> };
	try {
		text = fs.readFileSync(file, 'utf8');
		config = parseJson(text);
	} catch {
		return []; // none, or not readable: Claude Code reports that itself
	}
	const servers = config?.mcpServers;
	if (!servers || typeof servers !== 'object') return [];
	const old = Object.keys(servers).filter((key) =>
		startsNothing(root, servers[key])
	);
	if (old.length === 0) return [];

	const failed = {
		name: 'mcp-server',
		status: 'fail',
		problem: 'removed',
		detail: old.join(', ')
	} as const;
	if (!fix) return [failed];
	try {
		for (const key of old) delete servers[key];
		const indent = /^\{\r?\n([ \t]+)/.exec(text)?.[1] ?? 2;
		writeProjectFile(
			root,
			file,
			JSON.stringify(config, null, indent) + (text.endsWith('\n') ? '\n' : '')
		);
	} catch (error) {
		return [{ ...failed, repairError: (error as Error).message }];
	}
	return [
		{
			name: 'mcp-server',
			status: 'pass',
			fixed: true,
			detail: failed.detail
		}
	];
}
