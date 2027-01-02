/**
 * Guards the TaskGraph agent guide and the `taskgraph prime` rules against
 * drift from the code.
 *
 * The guide (repo's .taskgraph/CLAUDE.md and assets/AGENTS.md, the copy
 * `init` ships to users) and the prime rules name CLI commands, flags
 * and slash commands by hand. This extracts those names and asserts
 * each one is registered, so a rename or removal fails CI instead of silently
 * misleading agents. The flag check also runs over every user and agent doc
 * (apps/docs, README, docs/, .claude/rules, the plugin's markdown).
 *
 * Slash commands are checked against the plugin's command files.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { setupCLI } from '../../apps/cli/src/program.js';
import { JSON_OUTPUT_SCHEMA_VERSION } from '../../packages/tm-core/src/common/utils/json-output.js';
import { PRIME_RULES } from '../../packages/tm-core/src/modules/tasks/utils/prime-context.js';
import { codeSpans, stripComment } from './doc-code.js';

const rootDir = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../..'
);

const DOCS = ['.taskgraph/CLAUDE.md', 'assets/AGENTS.md'];

// The plugin is the only slash-command channel: one markdown file per command
const pluginCommands = new Set(
	fs
		.readdirSync(path.join(rootDir, 'packages/claude-code-plugin/commands'))
		.filter((file) => file.endsWith('.md'))
		.map((file) => file.slice(0, -3))
);

const program = setupCLI();
const commandsByName = new Map<string, Command>(
	program.commands.flatMap((c) =>
		[c.name(), ...c.aliases()].map((name) => [name, c] as const)
	)
);

function unique(values: string[]): string[] {
	return [...new Set(values)].sort();
}

/** `taskgraph <command> [subcommand] --flag …` invocations in a line of code */
function invocations(
	line: string
): Array<{ command: string; words: string[]; flags: string[] }> {
	return [
		...stripComment(line).matchAll(
			/(?:^|[\s"'(`=])taskgraph\s+([a-z][a-z-]*)((?:\s+(?!taskgraph\b)[^\s|;&]+)*)/g
		)
	].map((m) => ({
		command: m[1],
		words: m[2].split(/\s+/).filter((w) => w && !w.startsWith('-')),
		flags: [...m[2].matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)].map((f) => f[1])
	}));
}

/** Flags a command doesn't define, as `command --flag` */
function unknownFlags(calls: ReturnType<typeof invocations>): string[] {
	return calls.flatMap(({ command, words, flags }) => {
		let cmd = commandsByName.get(command);
		if (!cmd) return [];
		// Global options and the options of each command on the way down
		const known = new Set<string | undefined>([
			'--help',
			...program.options.map((o) => o.long),
			...cmd.options.map((o) => o.long)
		]);
		for (const word of words) {
			const sub: Command | undefined = cmd.commands.find(
				(c) => c.name() === word || c.aliases().includes(word)
			);
			if (!sub) break;
			cmd = sub;
			for (const o of cmd.options) known.add(o.long);
		}
		return flags.filter((f) => !known.has(f)).map((f) => `${command} ${f}`);
	});
}

describe.each(DOCS)('%s', (docPath) => {
	const doc = fs.readFileSync(path.join(rootDir, docPath), 'utf8');
	const spans = codeSpans(doc);
	const calls = spans.flatMap(invocations);
	const cliCommands = unique(calls.map((c) => c.command));

	const slashCommands = unique(
		spans.flatMap((s) =>
			[...s.matchAll(/\/taskgraph:([a-z][a-z-]*)/g)].map((m) => m[1])
		)
	);

	it('points agents at taskgraph prime (guards the extraction too)', () => {
		expect(cliCommands).toContain('prime');
		expect(cliCommands.length).toBeGreaterThanOrEqual(5);
	});

	it('stays short: prime carries the workflow rules', () => {
		expect(doc.trim().split('\n').length).toBeLessThanOrEqual(20);
	});

	it('only names CLI commands the program registers (or their aliases)', () => {
		expect(cliCommands.filter((c) => !commandsByName.has(c))).toEqual([]);
	});

	it('only uses flags those commands define', () => {
		expect(unknownFlags(calls)).toEqual([]);
	});

	it('only names slash commands the plugin ships', () => {
		expect(slashCommands.filter((c) => !pluginCommands.has(c))).toEqual([]);
	});
});

describe('taskgraph prime rules', () => {
	const calls = PRIME_RULES.flatMap((rule) => [
		...invocations(rule.text),
		...invocations(rule.command)
	]);

	it('name five taskgraph commands across the rules (guards the extraction)', () => {
		expect(calls.map((c) => c.command)).toEqual([
			'add-task',
			'set-status',
			'note',
			'add-task',
			'set-status'
		]);
	});

	it('only name CLI commands the program registers', () => {
		expect(
			calls.map((c) => c.command).filter((c) => !commandsByName.has(c))
		).toEqual([]);
	});

	it('only use flags those commands define', () => {
		expect(unknownFlags(calls)).toEqual([]);
	});
});

describe('the plugin skill and hooks', () => {
	const skill = fs.readFileSync(
		path.join(rootDir, 'packages/claude-code-plugin/skills/taskgraph/SKILL.md'),
		'utf8'
	);
	const hooks = JSON.parse(
		fs.readFileSync(
			path.join(rootDir, 'packages/claude-code-hooks/hooks/hooks.json'),
			'utf8'
		)
	);
	// Each hook runs a script by name; check the script's lines
	const hookCommands: string[] = Object.values(hooks.hooks).flatMap(
		(entries: any) =>
			entries.flatMap((e: any) =>
				e.hooks.flatMap((h: any) =>
					fs
						.readFileSync(
							path.join(
								rootDir,
								'packages/claude-code-hooks',
								h.command.match(/\/(hooks\/[\w-]+\.sh)/)[1]
							),
							'utf8'
						)
						.split('\n')
				)
			)
	);
	const calls = [
		...codeSpans(skill).flatMap(invocations),
		...hookCommands.flatMap(invocations)
	];

	it('name taskgraph commands (guards the extraction)', () => {
		const names = unique(calls.map((c) => c.command));
		expect(names).toEqual(expect.arrayContaining(['prime', 'next', 'note']));
		expect(calls).toContainEqual(
			expect.objectContaining({
				command: 'prime',
				flags: ['--project', '--unnoted-since']
			})
		);
	});

	it('only name CLI commands the program registers', () => {
		expect(
			calls.map((c) => c.command).filter((c) => !commandsByName.has(c))
		).toEqual([]);
	});

	it('only use flags those commands define', () => {
		expect(unknownFlags(calls)).toEqual([]);
	});
});

describe('docs that state the JSON output schemaVersion', () => {
	const read = (file: string) =>
		fs.readFileSync(path.join(rootDir, file), 'utf8');

	it('json-output.mdx gives the current version and a row for it (#1111)', () => {
		const page = read('apps/docs/capabilities/json-output.mdx');
		const rows = [...page.matchAll(/^\| `(\d+)` \|/gm)].map((m) =>
			Number(m[1])
		);

		expect(Number(page.match(/The current version is `(\d+)`/)?.[1])).toBe(
			JSON_OUTPUT_SCHEMA_VERSION
		);
		expect(rows[0]).toBe(JSON_OUTPUT_SCHEMA_VERSION);
	});

	it('.taskgraph/CLAUDE.md and assets/AGENTS.md give the current version', () => {
		for (const file of DOCS) {
			expect(
				Number(read(file).match(/`schemaVersion` \(now (\d+)\)/)?.[1])
			).toBe(JSON_OUTPUT_SCHEMA_VERSION);
		}
	});
});

describe('every doc that shows taskgraph invocations', () => {
	const pluginDirs = ['commands', 'skills', 'agents'].map(
		(d) => `packages/claude-code-plugin/${d}`
	);
	const files = [
		'README.md',
		'.taskgraph/CLAUDE.md',
		...['apps/docs', 'docs', '.claude/rules', ...pluginDirs].flatMap((dir) =>
			fs
				.readdirSync(path.join(rootDir, dir), { recursive: true })
				.map((f) => `${dir}/${f}`)
				.filter((f) => /\.mdx?$/.test(f) && !f.includes('node_modules'))
		)
	];

	it('finds invocations with flags (guards the extraction)', () => {
		const withFlags = files.filter((f) =>
			codeSpans(fs.readFileSync(path.join(rootDir, f), 'utf8'))
				.flatMap(invocations)
				.some((c) => c.flags.length > 0)
		);
		expect(withFlags.length).toBeGreaterThanOrEqual(20);
	});

	it.each(files)('%s only uses flags the CLI defines', (file) => {
		const calls = codeSpans(
			fs.readFileSync(path.join(rootDir, file), 'utf8')
		).flatMap(invocations);
		expect(unknownFlags(calls)).toEqual([]);
	});
});
