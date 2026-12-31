/**
 * @fileoverview The files a loop approval hashes: Claude Code's `.claude`
 * folder and the rest `loop-trust.ts` lists, with what they link to and import
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isWithin } from '../../common/utils/project-root-finder.js';

export const sha256 = (data: string | Buffer) =>
	createHash('sha256').update(data).digest('hex');

/**
 * A path as a disk that ignores case and look-alike or invisible characters
 * (macOS) would match it
 */
export const fold = (file: string) =>
	file
		.normalize('NFKD')
		.replace(/\p{Cf}/gu, '')
		.toLowerCase();

/** What the approval reads: a file in `files` alone, one in `trees` with all under it */
export interface ApprovedPaths {
	files: Set<string>;
	trees: Set<string>;
}

/** Bounds on the file walk, which runs before every loop iteration */
const CLAUDE_DIR_MAX_ENTRIES = 5000;
const CLAUDE_DIR_MAX_BYTES = 8 * 1024 * 1024;

/**
 * How far imports are followed from an instruction file. Claude Code's
 * memory docs (code.claude.com/docs/en/memory) say four hops and earlier
 * versions said five; a hop too many only asks once more
 */
const IMPORT_MAX_HOPS = 5;

/** Claude Code loads no instruction file or import larger than this */
const IMPORT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Every path a Claude Code instruction file could import with `@path`,
 * where a space is written `\ `, or attach with `@"path"`. Claude Code parses the Markdown first
 * (no import in a code block or span, one after `**` or a link's `[`, a
 * path that ends at markup or a `#fragment`). This doesn't parse, so it
 * can't skip an import that parser takes: any `@` starts a path, and the
 * path counts whole and cut before each punctuation mark in it.
 */
function importPaths(text: string): string[] {
	const paths = new Set<string>();
	const written = [
		...[...text.matchAll(/@((?:[^\s\\]|\\ )+)/g)].map(([, raw]) =>
			raw.replace(/\\ /g, ' ')
		),
		...[...text.matchAll(/(?=@"([^"]+)")/g)].map(([, quoted]) => quoted)
	];
	for (const whole of written) {
		paths.add(whole);
		for (const mark of whole.matchAll(/[^\p{L}\p{N}/ ]/gu))
			paths.add(whole.slice(0, mark.index));
	}
	paths.delete('');
	return [...paths];
}

/**
 * Every file under `starts` (paths from the project: `.claude` with its
 * rules, agents, commands, skills, hooks and settings, and the rest) as
 * [path, content] pairs in a fixed order, less Claude Code's
 * `.claude/worktrees` and an untracked `.claude/settings.local.json`. A
 * symlink gives its link text, and the content too when it resolves to a
 * file or folder inside the repository (`top`); links that leave it aren't
 * followed. A file past the
 * byte budget gives its size and change times, which rewriting it changes.
 * Past the entry cap the walk stops and a value that never repeats goes in,
 * so loop asks every time.
 * With them, each file inside the repository that a Markdown file among
 * them, or one of `instructions`, imports with `@path` (#1101). A folder, a
 * path in the home folder (`~`) and a path or link that leaves the
 * repository are not read.
 * @param tracked - From `trackedFiles`
 * @param instructions - Files hashed elsewhere, read here only for imports
 * @param paths - Gets each import, there or not, and each symlink
 * @param prompt - Text sent to Claude from `root`: the files it attaches with
 *   `@path` are read, but not what those name in turn
 */
export function fileTree(
	root: string,
	top: string,
	tracked: (file: string) => boolean,
	starts: string[],
	instructions: string[],
	paths: ApprovedPaths,
	prompt?: string
): unknown {
	const out: Array<[string, string]> = [];
	let seen = 0;
	let bytes = 0;
	/** The fewest hops each imported file was reached in */
	const imported = new Map<string, number>();
	/** @param hop - Imports between an instruction file and those in `text` */
	const scan = (file: string, text: string, hop: number) => {
		if (hop > IMPORT_MAX_HOPS) return;
		for (const target of importPaths(text)) {
			const full = path.resolve(path.dirname(file), target);
			if (target.startsWith('~') || !isWithin(top, full)) continue;
			paths.files.add(full);
			// Again when reached in fewer hops: its own imports then go further
			if ((imported.get(full) ?? Infinity) <= hop) continue;
			const rel = `@${path.relative(root, full)}`;
			try {
				const real = fs.realpathSync(full);
				const stat = fs.statSync(real);
				if (!isWithin(top, real) || !stat.isFile()) continue;
				imported.set(full, hop);
				if (++seen > CLAUDE_DIR_MAX_ENTRIES) return;
				out.push([rel, content(real, stat, hop + 1)]);
			} catch (error) {
				// A missing file adds nothing until it appears
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== 'ENOENT' && code !== 'ENOTDIR')
					out.push([rel, `error:${code}`]);
			}
		}
	};
	/** @param hop - Set for a file whose imports count */
	const content = (file: string, stat: fs.Stats, hop?: number) => {
		// Past the budget a file Claude Code would load is still read, for its imports
		if (
			bytes + stat.size > CLAUDE_DIR_MAX_BYTES &&
			!(hop && stat.size <= IMPORT_MAX_BYTES)
		)
			return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
		bytes += stat.size;
		const data = fs.readFileSync(file);
		if (hop) scan(file, data.toString('utf8'), hop);
		// Bytes, not text: decoding would make different binaries look alike
		return sha256(data);
	};
	const hopOf = (rel: string) => (/\.md$/i.test(rel) ? 1 : undefined);
	const visit = (rel: string): boolean => {
		if (++seen > CLAUDE_DIR_MAX_ENTRIES) return false;
		const full = path.join(root, rel);
		try {
			const stat = fs.lstatSync(full);
			if (stat.isSymbolicLink()) {
				paths.trees.add(full);
				out.push([rel, `link:${fs.readlinkSync(full)}`]);
				const target = fs.realpathSync(full);
				if (isWithin(top, target)) {
					const targetStat = fs.statSync(target);
					if (targetStat.isFile())
						out.push([rel, content(target, targetStat, hopOf(rel))]);
					else if (targetStat.isDirectory()) return walk(rel);
				}
			} else if (stat.isDirectory()) {
				return walk(rel);
			} else if (!stat.isFile()) {
				out.push([rel, 'special']); // A FIFO would block a read
			} else {
				out.push([rel, content(full, stat, hopOf(rel))]);
			}
		} catch (error) {
			out.push([rel, `error:${(error as NodeJS.ErrnoException).code}`]);
		}
		return true;
	};
	// Through a symlink too; a link loop ends at the entry cap or path length
	const walk = (rel: string): boolean => {
		for (const name of fs.readdirSync(path.join(root, rel)).sort()) {
			if (
				rel === '.claude' &&
				(name === 'worktrees' ||
					(name.toLowerCase() === 'settings.local.json' &&
						!tracked('.claude/settings.local.json')))
			)
				continue;
			if (!visit(`${rel}/${name}`)) return false;
		}
		return true;
	};
	for (const rel of instructions) {
		try {
			const file = fs.realpathSync(path.join(root, rel));
			if (isWithin(top, file)) scan(file, fs.readFileSync(file, 'utf8'), 1);
		} catch {
			// Missing: nothing to import
		}
	}
	if (prompt !== undefined)
		scan(path.join(root, 'prompt'), prompt, IMPORT_MAX_HOPS);
	return starts.every(visit) && seen <= CLAUDE_DIR_MAX_ENTRIES
		? out
		: randomUUID();
}
