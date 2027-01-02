/**
 * @fileoverview Text given to a command as a file, or as stdin for `-`
 * (`note --file`, `add-task --batch`).
 */

import fs from 'node:fs';

/** Thrown by readTextSource when the source is bigger than it may be */
export class SourceTooLargeError extends Error {}

/**
 * Read text from a file, or from stdin for `-`, stopping once it's past
 * `maxBytes` so a large file or an endless stream (`/dev/zero`, a forgotten
 * `tail -f`) can't fill memory.
 */
export async function readTextSource(
	file: string,
	maxBytes: number
): Promise<string> {
	const stream =
		file === '-'
			? process.stdin
			: fs.createReadStream(file, { highWaterMark: 64 * 1024 });
	const chunks: Buffer[] = [];
	let size = 0;
	try {
		for await (const chunk of stream) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += buffer.length;
			if (size > maxBytes) throw new SourceTooLargeError();
			chunks.push(buffer);
		}
	} finally {
		if (stream !== process.stdin) (stream as fs.ReadStream).destroy();
	}
	return Buffer.concat(chunks).toString('utf8');
}
