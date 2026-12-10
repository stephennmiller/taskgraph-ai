/**
 * @fileoverview Changelog fetching and parsing utilities
 */

import https from 'https';
import { PACKAGE_NAME, REPO_SLUG } from './constants.js';

/**
 * Fetch the GitHub release for a version and list its pull request titles
 */
export async function fetchChangelogHighlights(
	version: string
): Promise<string[]> {
	if (!SEMVER_RE.test(version)) return [];
	return new Promise((resolve) => {
		const options = {
			hostname: 'api.github.com',
			path: `/repos/${REPO_SLUG}/releases/tags/v${version}`,
			method: 'GET',
			headers: {
				Accept: 'application/vnd.github+json',
				'User-Agent': `${PACKAGE_NAME}/${version}`
			},
			// One deadline for the whole request, connecting included (#809)
			signal: AbortSignal.timeout(3000)
		};

		const req = https.request(options, (res) => {
			let data = '';

			res.on('data', (chunk) => {
				data += chunk;
			});

			res.on('end', () => {
				try {
					if (res.statusCode !== 200) {
						resolve([]);
						return;
					}

					const { body } = JSON.parse(data);
					resolve(typeof body === 'string' ? parseReleaseHighlights(body) : []);
				} catch {
					resolve([]);
				}
			});
		});

		req.on('error', () => {
			resolve([]);
		});

		req.end();
	});
}

/** Basic semver: also bounds the input before it is put in a RegExp */
export const SEMVER_RE = /^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/;

/**
 * Read the pull request titles from a release's generated notes, e.g.
 * `* fix: smaller CLI fixes by @user in https://github.com/o/r/pull/1`,
 * without their conventional-commit prefix
 * @internal - Exported for testing purposes only
 */
export function parseReleaseHighlights(notes: string): string[] {
	const highlights: string[] = [];
	for (const line of notes.split(/\r?\n/)) {
		const match = line.match(/^\* (.+) by @\S+ in https:\/\/\S+$/);
		if (!match) continue;
		const title = match[1].replace(/^[a-z]+(\([^)]*\))?!?:\s*/i, '').trim();
		if (title) highlights.push(title);
	}
	return highlights;
}
