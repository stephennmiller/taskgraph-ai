#!/usr/bin/env node
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The whole install, so a new heavy dependency fails CI instead of growing
// every install. It was 441 MB before taskgraph ran the user's own Claude Code.
const DEFAULT_BUDGET_MB = 35;

/**
 * The budget in MB from the command line, or the default when it's absent
 * @throws {Error} When the argument isn't a positive number, which would
 * otherwise compare as NaN and pass every install
 */
export function parseBudgetMB(arg) {
	if (arg === undefined) return DEFAULT_BUDGET_MB;
	const budgetMB = Number(arg);
	if (arg.trim() === '' || !Number.isFinite(budgetMB) || budgetMB <= 0) {
		throw new Error(`Budget must be a positive number of MB, got "${arg}"`);
	}
	return budgetMB;
}

/**
 * Bytes of the files under a node_modules directory, by file size (not disk
 * blocks, which vary by filesystem). Symlinks are not followed and a
 * hard-linked file counts once.
 */
export function measureInstall(nodeModulesDir) {
	let totalBytes = 0;
	const seen = new Set();

	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(path);
			} else if (entry.isFile()) {
				const { size, dev, ino } = lstatSync(path);
				const id = `${dev}:${ino}`;
				if (seen.has(id)) continue;
				seen.add(id);
				totalBytes += size;
			}
		}
	};
	walk(nodeModulesDir);

	return totalBytes;
}

const toMB = (bytes) => bytes / 1024 / 1024;

// Run by .github/scripts/pack-smoke.sh after installing the packed tarball.
// Usage: node check-install-size.mjs <node_modules> [budgetMB]
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [dir = 'node_modules', budgetArg] = process.argv.slice(2);
	let budgetMB;
	try {
		budgetMB = parseBudgetMB(budgetArg);
	} catch (error) {
		console.error(error.message);
		process.exit(2);
	}
	const size = toMB(measureInstall(dir));

	console.log(`Install size: ${size.toFixed(1)} MB of ${budgetMB} MB budget`);
	if (size > budgetMB) {
		console.error(
			`Install is over budget by ${(size - budgetMB).toFixed(1)} MB. ` +
				'Run `du -sh node_modules/* | sort -h` on a clean install to find the new weight.'
		);
		process.exit(1);
	}
}
