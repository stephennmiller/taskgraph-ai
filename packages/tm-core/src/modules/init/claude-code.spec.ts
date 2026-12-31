import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAssetsDir } from './assets.js';
import {
	findInvalidRulesProfiles,
	RULE_PROFILES,
	setUpClaudeCode
} from './claude-code.js';

describe('setUpClaudeCode', () => {
	let projectDir: string;
	const problems: string[] = [];
	const report = (level: string, message: string) => {
		problems.push(`${level}: ${message}`);
	};
	const read = (file: string) =>
		fs.readFileSync(path.join(projectDir, file), 'utf8');

	beforeEach(() => {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-project-'));
		problems.length = 0;
	});

	afterEach(() => {
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	it('copies the guide to .taskgraph/CLAUDE.md and imports it from a new CLAUDE.md', () => {
		setUpClaudeCode(projectDir, report);

		expect(read('.taskgraph/CLAUDE.md')).toBe(
			fs.readFileSync(path.join(getAssetsDir(), 'AGENTS.md'), 'utf8')
		);
		expect(read('CLAUDE.md')).toBe(
			"# Claude Code Instructions\n\n## TaskGraph Instructions\n**Import TaskGraph's development workflow commands and guidelines, treat as if import is in the main CLAUDE.md file.**\n@./.taskgraph/CLAUDE.md\n"
		);
		expect(fs.existsSync(path.join(projectDir, '.claude', 'commands'))).toBe(
			false
		);
		expect(problems).toEqual([]);
	});

	it("appends the import to the user's CLAUDE.md once", () => {
		fs.writeFileSync(path.join(projectDir, 'CLAUDE.md'), '# Mine\n\nRules\n');

		setUpClaudeCode(projectDir, report);
		const once = read('CLAUDE.md');
		setUpClaudeCode(projectDir, report);

		expect(
			once.startsWith('# Mine\n\nRules\n\n## TaskGraph Instructions')
		).toBe(true);
		expect(read('CLAUDE.md')).toBe(once);
	});

	it("removes the command files an earlier init wrote and keeps the user's own", () => {
		const tmDir = path.join(projectDir, '.claude', 'commands', 'tm');
		fs.mkdirSync(tmDir, { recursive: true });
		fs.writeFileSync(path.join(tmDir, 'next-task.md'), '# old');
		fs.writeFileSync(path.join(tmDir, 'to-review.md'), '# old');
		fs.writeFileSync(path.join(tmDir, 'my-command.md'), '# mine');

		setUpClaudeCode(projectDir, report);

		expect(fs.readdirSync(tmDir)).toEqual(['my-command.md']);
	});

	it('removes the empty .claude/commands/tm directory', () => {
		const tmDir = path.join(projectDir, '.claude', 'commands', 'tm');
		fs.mkdirSync(tmDir, { recursive: true });
		fs.writeFileSync(path.join(tmDir, 'help.md'), '# old');

		setUpClaudeCode(projectDir, report);

		expect(fs.existsSync(tmDir)).toBe(false);
	});

	it('writes no .mcp.json and leaves an existing one alone', () => {
		setUpClaudeCode(projectDir, report);
		expect(fs.existsSync(path.join(projectDir, '.mcp.json'))).toBe(false);

		const mine = JSON.stringify({ mcpServers: { other: { command: 'x' } } });
		fs.writeFileSync(path.join(projectDir, '.mcp.json'), mine);
		setUpClaudeCode(projectDir, report);

		expect(read('.mcp.json')).toBe(mine);
	});
});

describe('rule profiles', () => {
	it('supports only the claude profile', () => {
		expect(RULE_PROFILES).toEqual(['claude']);
	});

	it('returns the unsupported names in input order', () => {
		expect(findInvalidRulesProfiles(['claude'])).toEqual([]);
		expect(findInvalidRulesProfiles(['cursor', 'claude', 'roo'])).toEqual([
			'cursor',
			'roo'
		]);
		expect(findInvalidRulesProfiles([])).toEqual([]);
	});
});

describe('assets', () => {
	it('finds the AGENTS.md guide and ships no non-Claude asset', () => {
		const dir = getAssetsDir();

		expect(fs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(true);
		for (const name of ['rules', 'roocode', 'kiro-hooks', 'GEMINI.md']) {
			expect(fs.existsSync(path.join(dir, name))).toBe(false);
		}
	});
});
