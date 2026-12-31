/**
 * @fileoverview init's Claude Code integration: `.taskgraph/CLAUDE.md` (the
 * AGENTS.md asset) imported from the project's CLAUDE.md. Slash commands ship
 * as the Claude Code plugin; the copies an older init wrote are removed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pruneLegacySlashCommands } from '@tm/profiles';
import { getLogger } from '../../common/logger/index.js';
import { writeProjectFile } from '../storage/adapters/file-storage/file-operations.js';
import { readAsset } from './assets.js';

/** Where init reports a step that failed without stopping it */
export type InitReport = (level: 'warn' | 'error', message: string) => void;

/** The rule profiles init can install; TaskGraph supports Claude Code only */
export const RULE_PROFILES = ['claude'] as const;
export type RulesProfile = (typeof RULE_PROFILES)[number];

/** Names in the list that are not supported rule profiles, in input order */
export function findInvalidRulesProfiles(names: string[]): string[] {
	return names.filter(
		(name) => !(RULE_PROFILES as readonly string[]).includes(name)
	);
}

const IMPORT_LINE = '@./.taskgraph/CLAUDE.md';
const IMPORT_SECTION = `\n## TaskGraph Instructions\n**Import TaskGraph's development workflow commands and guidelines, treat as if import is in the main CLAUDE.md file.**\n${IMPORT_LINE}`;

const errorText = (error: unknown) => (error as Error).message;

/** CLAUDE.md may link to another project file, as init allows */
const writeRootFile = (projectRoot: string, file: string, content: string) =>
	writeProjectFile(projectRoot, file, content, { linkInProject: true });

/** Set up Claude Code in `projectRoot` */
export function setUpClaudeCode(projectRoot: string, report: InitReport): void {
	const log = getLogger('Init');

	// Remove the command copies an older init wrote; the plugin replaces them
	try {
		const { removed } = pruneLegacySlashCommands(projectRoot);
		if (removed.length > 0) {
			log.debug(
				`[Claude] Removed ${removed.length} old slash command files from .claude/commands/tm`
			);
		}
	} catch (error) {
		report(
			'error',
			`[Claude] Failed to remove old slash command files: ${errorText(error)}`
		);
	}

	const userClaudeFile = path.join(projectRoot, 'CLAUDE.md');
	try {
		writeProjectFile(
			projectRoot,
			path.join('.taskgraph', 'CLAUDE.md'),
			readAsset('AGENTS.md')
		);
		if (fs.existsSync(userClaudeFile)) {
			const content = fs.readFileSync(userClaudeFile, 'utf8');
			if (!content.includes(IMPORT_LINE)) {
				writeRootFile(
					projectRoot,
					userClaudeFile,
					`${content.trim()}\n${IMPORT_SECTION}\n`
				);
			}
		} else {
			writeRootFile(
				projectRoot,
				userClaudeFile,
				`# Claude Code Instructions\n${IMPORT_SECTION}\n`
			);
		}
	} catch (error) {
		report(
			'error',
			`[Claude] Failed to set up Claude instructions: ${errorText(error)}`
		);
	}
}
