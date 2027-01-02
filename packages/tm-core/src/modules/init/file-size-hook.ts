/**
 * @fileoverview `taskgraph init --file-size-hook`: the pre-commit check that
 * blocks staged files over 5,000 tokens, copied from assets/githooks/ into
 * .githooks/ and turned on for this clone and, through package.json's
 * `prepare` script, for every clone after it
 */

import fs from 'node:fs';
import path from 'node:path';
import { errorText } from '../../common/errors/file-errors.js';
import { runGitSync } from '../../common/utils/git-utils.js';
import { parseJson } from '../../common/utils/parse-json.js';
import { isInsideGitWorkTree } from '../git/merge-driver/merge-driver-files.js';
import { writeProjectFile } from '../storage/adapters/file-storage/file-operations.js';
import type { InitReport } from './claude-code.js';
import type { InitChange } from './init-changes.js';
import { copyTemplateFile } from './project-files.js';

const HOOKS_DIR = '.githooks';
const INSTALL_COMMAND = `node ${HOOKS_DIR}/install.mjs`;
const ENABLE_COMMAND = `git config core.hooksPath ${HOOKS_DIR}`;

/** What the hook step changed, and what the user has to finish */
interface FileSizeHookResult {
	changes: InitChange[];
	hints: InitChange[];
}

/**
 * Add `"prepare": "node .githooks/install.mjs"` to package.json. A prepare
 * script the project already has is left alone.
 * @returns 'added', 'kept' (has its own), 'present' (already runs it) or
 * 'none' (no package.json, or one that can't be read)
 */
function addPrepareScript(
	projectRoot: string,
	report: InitReport
): 'added' | 'kept' | 'present' | 'none' {
	const file = path.join(projectRoot, 'package.json');
	if (!fs.existsSync(file)) return 'none';
	try {
		const text = fs.readFileSync(file, 'utf8');
		const pkg = parseJson(text);
		const prepare = pkg.scripts?.prepare;
		if (typeof prepare === 'string') {
			return prepare.includes(INSTALL_COMMAND) ? 'present' : 'kept';
		}
		pkg.scripts = { ...pkg.scripts, prepare: INSTALL_COMMAND };
		// Keep the file's own indentation
		const indent = /^[ \t]+/m.exec(text)?.[0] ?? '  ';
		writeProjectFile(
			projectRoot,
			file,
			`${JSON.stringify(pkg, null, indent)}\n`
		);
		return 'added';
	} catch (error) {
		report(
			'warn',
			`Couldn't add the prepare script to package.json: ${errorText(error)}`
		);
		return 'none';
	}
}

/** The repository's top folder, or null outside one */
function gitTopLevel(projectRoot: string): string | null {
	if (!isInsideGitWorkTree(projectRoot)) return null;
	return runGitSync(['rev-parse', '--show-toplevel'], { cwd: projectRoot })
		.toString()
		.trim();
}

/**
 * Point this clone's core.hooksPath at .githooks, as install.mjs does
 * @returns why the hook is off, or null once it's on
 */
function enableHooksPath(projectRoot: string): string | null {
	if (!isInsideGitWorkTree(projectRoot)) {
		return `off: not a Git repository; run \`${ENABLE_COMMAND}\` in one`;
	}
	let current = '';
	try {
		current = runGitSync(['config', '--get', 'core.hooksPath'], {
			cwd: projectRoot
		})
			.toString()
			.trim();
	} catch {
		// not set
	}
	if (current && current !== HOOKS_DIR) {
		return `off: Git runs hooks from ${current}; \`${ENABLE_COMMAND}\` switches`;
	}
	if (!current) {
		// core.hooksPath would silently stop the hooks lefthook, pre-commit
		// and the like installed in .git/hooks
		const gitHooks = path.resolve(
			projectRoot,
			runGitSync(['rev-parse', '--git-path', 'hooks'], { cwd: projectRoot })
				.toString()
				.trim()
		);
		const own = fs.existsSync(gitHooks)
			? fs.readdirSync(gitHooks).filter((name) => !name.endsWith('.sample'))
			: [];
		if (own.length > 0) {
			return `off: ${gitHooks} has hooks (${own.join(', ')}) that \`${ENABLE_COMMAND}\` would turn off; move them to ${HOOKS_DIR}/ first`;
		}
		runGitSync(['config', 'core.hooksPath', HOOKS_DIR], { cwd: projectRoot });
	}
	return null;
}

/**
 * Write .githooks/check-file-size.mjs, pre-commit and install.mjs (keeping
 * any the project has) and turn the hook on
 */
export function installFileSizeHook(
	projectRoot: string,
	report: InitReport
): FileSizeHookResult {
	// Git runs .githooks/ from the top of the repository, so hooks written
	// in a folder below it would never run
	const top = gitTopLevel(projectRoot);
	if (top && fs.realpathSync(top) !== fs.realpathSync(projectRoot)) {
		return {
			changes: [],
			hints: [
				{
					path: `${HOOKS_DIR}/`,
					note: `not added: Git runs hooks from ${top}; run \`taskgraph init --file-size-hook\` there`
				}
			]
		};
	}
	const ownPreCommit = path.join(projectRoot, HOOKS_DIR, 'pre-commit');
	const hadPreCommit = fs.existsSync(ownPreCommit);
	let wrote = false;
	for (const name of ['check-file-size.mjs', 'install.mjs', 'pre-commit']) {
		wrote =
			copyTemplateFile(
				`githooks/${name}`,
				projectRoot,
				path.join(HOOKS_DIR, name),
				report,
				name === 'pre-commit' ? 0o755 : undefined
			) || wrote;
	}

	const changes: InitChange[] = [];
	const hints: InitChange[] = [];
	if (wrote) {
		changes.push({
			path: `${HOOKS_DIR}/`,
			note: 'pre-commit check for files over 5,000 tokens; commit it'
		});
	}
	if (
		hadPreCommit &&
		!fs.readFileSync(ownPreCommit, 'utf8').includes('check-file-size.mjs')
	) {
		hints.push({
			path: `${HOOKS_DIR}/pre-commit`,
			note: `is the project's own; add \`node ${HOOKS_DIR}/check-file-size.mjs\` to it`
		});
	}

	const prepare = addPrepareScript(projectRoot, report);
	if (prepare === 'added') {
		changes.push({
			path: 'package.json',
			note: '`prepare` turns the hook on in each clone'
		});
	} else if (prepare === 'kept') {
		hints.push({
			path: 'package.json',
			note: `has its own \`prepare\` script; add \`${INSTALL_COMMAND}\` to it`
		});
	}

	let off: string | null;
	try {
		off = enableHooksPath(projectRoot);
	} catch (error) {
		report('warn', `Couldn't turn on the pre-commit hook: ${errorText(error)}`);
		return { changes, hints };
	}
	if (off) {
		hints.push({ path: `${HOOKS_DIR}/`, note: off });
	} else if (prepare === 'none') {
		hints.push({
			path: `${HOOKS_DIR}/`,
			note: `on here; other clones run \`${ENABLE_COMMAND}\``
		});
	}
	return { changes, hints };
}
