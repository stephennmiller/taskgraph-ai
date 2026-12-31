/**
 * Make a file from a project's .taskgraph/ comparable across builds and runs:
 * strip what differs without meaning anything.
 *
 *  - timestamps become <timestamp>
 *  - the project and work directories become <project> and <work>
 *  - in JSON: metadata.schemaVersion (a newer build writes it, an older one
 *    does not) is dropped and object keys are sorted. Array order is kept.
 *  - in captured command output (stdout.json): the top-level schemaVersion
 *    of a --json payload is dropped, for the same reason
 */

import fs from 'node:fs';

const TIMESTAMP =
	/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?/g;

/** A path and its symlink-resolved form (macOS tmp is under /private). */
function pathForms(dir) {
	const forms = [dir];
	try {
		const real = fs.realpathSync(dir);
		if (real !== dir) forms.unshift(real); // longer first
	} catch {
		// not on disk; use as given
	}
	return forms;
}

const LOCALE_DATE = /\b\d{1,2}\/\d{1,2}\/\d{4}\b/g;
function cleanJson(value, parentKey = '') {
	if (Array.isArray(value)) return value.map((v) => cleanJson(v));
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.keys(value)
				.filter((key) => !(parentKey === 'metadata' && key === 'schemaVersion'))
				.sort()
				.map((key) => [key, cleanJson(value[key], key)])
		);
	}
	return value;
}

/**
 * @param {string} name File name or relative path; `.json` files are parsed
 * @param {string} text File content
 * @param {{projectDir: string, workDir: string}} context Directories to mask
 * @returns {string} Normalized content
 */
export function normalizeSnapshot(name, text, { projectDir, workDir }) {
	let out = text;
	for (const [dir, placeholder] of [
		[projectDir, '<project>'],
		[workDir, '<work>']
	]) {
		for (const form of pathForms(dir)) out = out.replaceAll(form, placeholder);
	}
	out = out.replace(TIMESTAMP, '<timestamp>');
	// tag copy writes "created on <locale date>" into tasks.json as well
	out = out.replace(LOCALE_DATE, '<date>');
	if (name.endsWith('.json')) {
		try {
			const parsed = JSON.parse(out);
			if (name === 'stdout.json' && parsed && !Array.isArray(parsed)) {
				delete parsed.schemaVersion;
			}
			return `${JSON.stringify(cleanJson(parsed), null, 2)}\n`;
		} catch {
			// not valid JSON; keep the masked text
		}
	}
	return out;
}
