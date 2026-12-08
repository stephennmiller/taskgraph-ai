/**
 * Points git at the hooks in .githooks. Runs from the "prepare" script.
 * Never fails an install: outside a git checkout, or when another hooks path
 * is already configured, it does nothing.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';

const git = (...args) =>
	execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'] })
		.toString()
		.trim();

try {
	git('rev-parse', '--git-dir');

	let current = '';
	try {
		current = git('config', '--get', 'core.hooksPath');
	} catch {
		// not set
	}

	if (current && current !== '.githooks') {
		console.log(
			`Leaving core.hooksPath as "${current}"; the hooks in .githooks are not installed.`
		);
	} else if (!current) {
		// core.hooksPath would silently stop hooks installed in .git/hooks
		const gitHooks = git('rev-parse', '--git-path', 'hooks');
		const own = existsSync(gitHooks)
			? readdirSync(gitHooks).filter((name) => !name.endsWith('.sample'))
			: [];
		if (own.length > 0) {
			console.log(
				`Leaving the hooks in ${gitHooks} (${own.join(', ')}); the hooks in .githooks are not installed.`
			);
		} else {
			git('config', 'core.hooksPath', '.githooks');
		}
	}
} catch {
	// not a git checkout, or git is unavailable
}
