/**
 * @fileoverview Git options that keep one git command from running any hook
 */

import { runGit } from '../../../common/utils/git-utils.js';

/** `-c` options that turn off the hooks folder and each hook named in git config (newer git) */
export async function hooksOffArgs(cwd: string): Promise<string[]> {
	const { stdout } = await runGit(
		['config', '-z', '--name-only', '--get-regexp', '^hook\\..*\\.'],
		{ cwd }
	).catch((error) => {
		if (error.code === 1) return { stdout: '' }; // None set
		throw error;
	});
	const names = new Set(
		stdout
			.split('\0')
			.filter(Boolean)
			.map((key) => key.slice(0, key.lastIndexOf('.')))
	);
	return [
		'core.hooksPath=/dev/null',
		...[...names].map((name) => `${name}.enabled=false`)
	].flatMap((option) => ['-c', option]);
}
