/**
 * @fileoverview File operations with atomic writes and cross-process locking
 *
 * Writes go through a randomly named temp file that is renamed into place,
 * and proper-lockfile provides cross-process locking to prevent lost updates.
 */

import { randomBytes } from 'node:crypto';
import fsSync, { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { TASKGRAPH_DIR } from '../../../../common/constants/paths.js';
import {
	assertWritable,
	invalidJsonError
} from '../../../../common/errors/file-errors.js';
import {
	ERROR_CODES,
	errorWithHint,
	TaskGraphError
} from '../../../../common/errors/taskgraph-error.js';
import { parseJson } from '../../../../common/utils/parse-json.js';
import { isWithin } from '../../../../common/utils/project-root-finder.js';
import { writeAtomically } from '../../../../common/utils/write-atomically.js';
import { resolvesWithin } from '../../../migration/import-paths.js';

/** A lock whose holder hasn't refreshed it for this long is dead, so it is taken over */
const LOCK_STALE_MS = 10_000;
/**
 * How long to wait for another process: past LOCK_STALE_MS, so a killed
 * one's lock is taken over, and long enough for the CLI next to a busy loop
 * (#697). Writers in this process don't compete for it: `enqueueWrite` runs
 * one at a time
 */
const LOCK_WAIT_MS = 15_000;
/** A wait longer than this is said, or the command looks stuck */
const LOCK_QUIET_MS = 1000;

/**
 * Tail of the in-process write queue for one resolved path. One process
 * can hold several FileOperations that write at the same time, so the queue has to live on the module. A failed write
 * does not block the rest: the tail always settles.
 */
const writeQueueTails = new Map<string, Promise<void>>();

function enqueueWrite<T>(
	filePath: string,
	write: () => Promise<T>
): Promise<T> {
	const key = path.resolve(filePath);
	const previous = writeQueueTails.get(key) ?? Promise.resolve();
	const run = previous.then(write);
	const tail = run.then(
		() => undefined,
		() => undefined
	);
	writeQueueTails.set(key, tail);
	void tail.then(() => {
		if (writeQueueTails.get(key) === tail) writeQueueTails.delete(key);
	});
	return run;
}

/**
 * Refuse a file or folder that is a symlink, so a write can't be pointed
 * elsewhere (#616)
 */
export async function refuseSymlink(filePath: string): Promise<void> {
	refuseSymlinkSync(filePath);
}

export function refuseSymlinkSync(filePath: string): void {
	const info = fsSync.lstatSync(filePath, { throwIfNoEntry: false });
	if (info?.isSymbolicLink()) {
		throw new TaskGraphError(
			`Refusing to write ${filePath}: it is a symlink`,
			ERROR_CODES.FILE_WRITE_ERROR,
			{
				resource: filePath,
				userMessage: `${filePath} is a symlink; TaskGraph won't write through it. Replace it with a regular file or folder.`
			}
		);
	}
}

/**
 * Refuse the file's folder, and the `.taskgraph` folder above it, when one
 * is a symlink: a committed link would send the file, its temp files and
 * its lock folder wherever the link points (#782)
 */
export function refuseSymlinkedFolders(filePath: string): void {
	const dir = path.dirname(filePath);
	refuseSymlinkSync(dir);
	const parent = path.dirname(dir);
	if (path.basename(parent) === TASKGRAPH_DIR) refuseSymlinkSync(parent);
}

interface ProjectFileOptions {
	/**
	 * Write a temp file beside it, then rename over it. The rename replaces
	 * a symlinked file instead of following it, so the file isn't refused.
	 */
	atomic?: boolean;
	/** 'wx': fail with EEXIST when the file exists */
	flag?: 'wx';
	/** File mode for a file this creates, e.g. 0o755 for a Git hook */
	mode?: number;
	/**
	 * Allow the file to be a link that stays inside `root`, as init allows
	 * CLAUDE.md -> AGENTS.md; a link out of `root` is still refused
	 */
	linkInProject?: boolean;
}

/**
 * Refuse every symlinked folder between `root` and the file. A path outside
 * `root` (one the user named) has no folders checked.
 * @returns The absolute path
 * @throws {TaskGraphError} FILE_WRITE_ERROR
 */
function refuseLinkedFolders(root: string, file: string): string {
	const top = path.resolve(root);
	const full = path.resolve(top, file);
	if (!isWithin(top, full)) return full;
	let dir = top;
	for (const part of path.relative(top, path.dirname(full)).split(path.sep)) {
		if (!part) continue;
		dir = path.join(dir, part);
		refuseSymlinkSync(dir);
	}
	return full;
}

/**
 * Write a file in the project, creating its folders. Every write into the
 * project goes through here or one of the functions below it, so none can follow a
 * committed symlink out of it (GHSA-62pv, #616, #782, #1072);
 * src/project-writes.spec.ts fails on a write that doesn't.
 * @param file - Absolute, or relative to `root`
 * @throws {TaskGraphError} FILE_WRITE_ERROR when a link is refused
 */
export function writeProjectFile(
	root: string,
	file: string,
	content: string | Buffer,
	{ atomic, flag, mode, linkInProject }: ProjectFileOptions = {}
): void {
	const full = refuseLinkedFolders(root, file);
	if (!atomic && !(linkInProject && resolvesWithin(root, full))) {
		refuseSymlinkSync(full);
	}
	fsSync.mkdirSync(path.dirname(full), { recursive: true });
	if (atomic) writeAtomically(full, content);
	else fsSync.writeFileSync(full, content, { flag, mode });
}

/** Append to a file in the project, refusing links as writeProjectFile does */
export async function appendProjectFile(
	root: string,
	file: string,
	content: string
): Promise<void> {
	const full = refuseLinkedFolders(root, file);
	refuseSymlinkSync(full);
	await fs.mkdir(path.dirname(full), { recursive: true });
	await fs.appendFile(full, content, 'utf-8');
}

/**
 * Create a folder in the project, and the folders above it, refusing a
 * linked one on the way as writeProjectFile does
 */
export function makeProjectDir(root: string, dir: string): void {
	const full = path.dirname(refuseLinkedFolders(root, path.join(dir, 'file')));
	fsSync.mkdirSync(full, { recursive: true });
}

/**
 * Delete a file in the project if it exists. A linked folder on the way is
 * refused; a linked file is removed itself, never the file it points to
 */
export function removeProjectFile(root: string, file: string): void {
	fsSync.rmSync(refuseLinkedFolders(root, file), { force: true });
}

/**
 * Rename a file in the project, refusing a linked folder on either path
 * @throws The rename's own error, such as ENOENT when `from` is missing
 */
export function renameProjectFile(
	root: string,
	from: string,
	to: string
): void {
	fsSync.renameSync(
		refuseLinkedFolders(root, from),
		refuseLinkedFolders(root, to)
	);
}

const WINDOWS_BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Replace a file atomically. The temp file gets a random name and is created
 * with O_CREAT|O_EXCL, so a symlink planted next to the file can't redirect
 * the write (#616). Written and renamed in one step, so Ctrl-C can't land in
 * between and leave the temp file behind.
 *
 * On Windows, renaming over a file another process has open (an antivirus
 * scan, an editor) fails briefly. Retry as steno did: up to 10 tries, 100 ms
 * apart.
 */
async function writeFileAtomic(
	filePath: string,
	content: string
): Promise<void> {
	const tempPath = path.join(
		path.dirname(filePath),
		`.${path.basename(filePath)}.${randomBytes(8).toString('hex')}.tmp`
	);
	try {
		fsSync.writeFileSync(tempPath, content, { flag: 'wx' });
		for (let attempt = 1; ; attempt++) {
			try {
				return fsSync.renameSync(tempPath, filePath);
			} catch (err: any) {
				if (attempt >= 10 || !WINDOWS_BUSY_CODES.has(err?.code)) throw err;
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		}
	} catch (err) {
		await fs.rm(tempPath, { force: true }).catch(() => undefined);
		throw err;
	}
}

/**
 * Handles atomic file operations with cross-process locking mechanism.
 */
interface ModifyJsonOptions {
	afterWrite?: () => Promise<void>;
	skipWrite?: () => boolean;
}

export class FileOperations {
	/**
	 * Read and parse JSON file
	 */
	async readJson(filePath: string): Promise<any> {
		let content = '';
		try {
			content = await fs.readFile(filePath, 'utf-8');
			return parseJson(content);
		} catch (error: any) {
			if (error.code === 'ENOENT') {
				throw error; // Re-throw ENOENT for caller to handle
			}
			if (error instanceof SyntaxError) {
				throw invalidJsonError(filePath, content, error);
			}
			throw new Error(`Failed to read file ${filePath}: ${error.message}`);
		}
	}

	/**
	 * Take the cross-process lock. The legacy scripts keep `<file>.lock` as a
	 * plain file, but proper-lockfile needs a directory there and fails with
	 * ENOTDIR when it tries to expire a crashed writer's file. Move a stale
	 * lock file aside first; a fresh one is left, so its owner still blocks us.
	 * Every write takes this lock, so a symlinked file is refused here.
	 *
	 * lockSync makes the lock and registers it for removal in one step. The
	 * async call leaves a gap between the two, and Ctrl-C in it left a lock
	 * that held up the next command until it went stale.
	 */
	private async acquireLock(filePath: string): Promise<() => void> {
		await refuseSymlink(filePath);
		const lockPath = `${filePath}.lock`;
		try {
			const info = await fs.lstat(lockPath);
			if (!info.isDirectory() && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
				const aside = `${lockPath}.stale.${process.pid}.${Date.now()}`;
				// A concurrent writer may already have moved it; that is fine.
				// Anything else (EACCES) surfaces here instead of as proper-lockfile's ENOTDIR
				await fs.rename(lockPath, aside).catch((err) => {
					if (err.code !== 'ENOENT') throw err;
				});
				await fs.rm(aside, { force: true });
			}
		} catch (err: any) {
			if (err.code !== 'ENOENT') throw err;
		}
		const started = Date.now();
		for (let said = false; ; ) {
			try {
				return lockfile.lockSync(filePath, {
					stale: LOCK_STALE_MS,
					realpath: false // Don't resolve symlinks (faster)
				});
			} catch (err: any) {
				// Windows refuses a folder another process is just removing
				const busy =
					process.platform === 'win32' &&
					WINDOWS_BUSY_CODES.has(err.code) &&
					Date.now() - started < LOCK_QUIET_MS;
				if (err.code !== 'ELOCKED' && !busy) throw err;
			}
			const waited = Date.now() - started;
			const name = path.basename(filePath);
			if (waited > LOCK_WAIT_MS) {
				throw errorWithHint(
					ERROR_CODES.FILE_WRITE_ERROR,
					`Another TaskGraph command is still writing ${name}`,
					'Nothing was saved. Try again once it finishes'
				);
			}
			if (!said && waited > LOCK_QUIET_MS) {
				said = true;
				process.stderr.write(
					`Waiting for another TaskGraph command to finish with ${name}. If one was just killed, this takes about 10 seconds\n`
				);
			}
			// Random, so waiters don't retry in step
			await new Promise((resolve) =>
				setTimeout(resolve, 50 + Math.random() * 150)
			);
		}
	}

	/**
	 * Read-modify-write JSON file with cross-process locking.
	 * Writes atomically (see writeFileAtomic) under a proper-lockfile lock.
	 * Re-reads file inside lock to prevent lost updates from stale snapshots.
	 * @param filePath - Path to the JSON file
	 * @param modifier - Function that receives current data and returns modified data
	 * @param options.afterWrite - Runs after the write, before the lock is
	 *   released (to update a second file in step with this one)
	 * @param options.skipWrite - Asked after the modifier ran: true leaves the
	 *   file byte-identical, unwritten
	 */
	async modifyJson<T = any>(
		filePath: string,
		modifier: (currentData: T) => T | Promise<T>,
		options: ModifyJsonOptions = {}
	): Promise<void> {
		await enqueueWrite(filePath, () =>
			this.modifyJsonExclusive(filePath, modifier, options)
		);
	}

	/**
	 * modifyJson while this process's queue for filePath is held.
	 * A modifier must not call back into this file: the queue (and the file
	 * lock) are already held, so that call would wait for itself.
	 */
	private async modifyJsonExclusive<T = any>(
		filePath: string,
		modifier: (currentData: T) => T | Promise<T>,
		options: ModifyJsonOptions = {}
	): Promise<void> {
		// Ensure file exists for locking (proper-lockfile requires this)
		const created = await this.ensureFileExists(filePath);

		// Acquire cross-process lock
		let release: (() => void) | null = null;
		let written = false;
		try {
			release = await this.acquireLock(filePath);

			// Re-read file INSIDE lock to get current state
			// This prevents lost updates from stale snapshots
			let currentData: T;
			try {
				const content = await fs.readFile(filePath, 'utf-8');
				currentData = parseJson(content);
			} catch (err: any) {
				// Distinguish between expected empty/new files and actual corruption
				if (err.code === 'ENOENT') {
					// File doesn't exist yet - start fresh
					currentData = {} as T;
				} else if (err instanceof SyntaxError) {
					// Check if it's just an empty file (our ensureFileExists writes '{}')
					const content = await fs.readFile(filePath, 'utf-8').catch(() => '');
					if (content.trim() === '' || content.trim() === '{}') {
						currentData = {} as T;
					} else {
						// Actual JSON corruption - this is a serious error
						throw invalidJsonError(filePath, content, err);
					}
				} else {
					// Other errors (permission, I/O) should be surfaced
					throw new Error(
						`Failed to read ${filePath} for modification: ${err.message}`
					);
				}
			}

			// Apply modification
			const newData = await modifier(currentData);
			const json = JSON.stringify(newData, null, 2);

			if (!created && options.skipWrite?.()) {
				// The modifier left the file as it was
			} else if (created && json === '{}') {
				// Nothing to store in a file we created only to lock it (#704)
				await this.removePlaceholder(filePath);
			} else {
				await writeFileAtomic(filePath, json);
				written = true;
			}
			await options.afterWrite?.();
		} catch (err) {
			// Don't leave our '{}' placeholder behind (#667)
			if (created && !written && release)
				await this.removePlaceholder(filePath);
			throw err;
		} finally {
			if (release) {
				try {
					release();
				} catch (err: any) {
					// Log but don't throw - lock may have been released already
					// Other errors should be visible for debugging
					if (process.env.DEBUG || process.env.TASKGRAPH_DEBUG === 'true') {
						console.warn(
							`[WARN] Lock release warning for ${filePath}: ${err.message}`
						);
					}
				}
			}
		}
	}

	/**
	 * Remove the '{}' that ensureFileExists created. Call it under the lock;
	 * it keeps a file another process filled before we locked it.
	 */
	private async removePlaceholder(filePath: string): Promise<void> {
		const content = await fs.readFile(filePath, 'utf-8').catch(() => '');
		// A failed rm (Windows EPERM) must not hide the caller's error
		if (content.trim() === '{}')
			await fs.rm(filePath, { force: true }).catch(() => undefined);
	}

	/**
	 * Ensure file exists for locking (proper-lockfile requires the file to exist).
	 * Uses atomic creation with 'wx' flag to prevent TOCTOU race conditions.
	 * Returns true when this call created the file. Runs before anything is
	 * written, so a symlinked folder is refused here.
	 */
	private async ensureFileExists(filePath: string): Promise<boolean> {
		refuseSymlinkedFolders(filePath);
		const dir = path.dirname(filePath);
		await fs.mkdir(dir, { recursive: true });
		// The lock and the temp file go in the folder
		await assertWritable(dir);
		try {
			// Use 'wx' flag for atomic create - fails if file exists (prevents race)
			await fs.writeFile(filePath, '{}', { flag: 'wx' });
			return true;
		} catch (err: any) {
			// EEXIST is expected if another process created the file - that's fine
			if (err.code !== 'EEXIST') {
				throw err;
			}
			return false;
		}
	}

	/**
	 * Check if file exists
	 */
	async exists(filePath: string): Promise<boolean> {
		try {
			await fs.access(filePath, constants.F_OK);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Get file stats
	 */
	async getStats(filePath: string) {
		return fs.stat(filePath);
	}

	/**
	 * Create directory recursively
	 */
	async ensureDir(dirPath: string): Promise<void> {
		try {
			await fs.mkdir(dirPath, { recursive: true });
		} catch (error: any) {
			throw new Error(
				`Failed to create directory ${dirPath}: ${error.message}`
			);
		}
	}
}
