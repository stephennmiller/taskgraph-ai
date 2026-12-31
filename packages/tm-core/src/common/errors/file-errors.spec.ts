import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	conflictFix,
	conflictLine,
	describePermissionError,
	invalidJsonError
} from './file-errors.js';

describe('describePermissionError', () => {
	it('says a read-only disk apart from a denied file', () => {
		expect(
			describePermissionError(
				new Error("EROFS: read-only file system, open '/srv/tasks.json'")
			)?.message
		).toBe("Can't open /srv/tasks.json: the disk is read-only");
	});

	it('leaves any other error alone', () => {
		expect(
			describePermissionError(
				new Error("ENOENT: no such file or directory, open '/srv/a'")
			)
		).toBeUndefined();
	});
});

describe('merge conflicts', () => {
	const conflicted = '{\n"a": 1,\n<<<<<<< HEAD\n"b": 2\n=======\n}\n';

	it('finds the line of the first marker', () => {
		expect(conflictLine(conflicted)).toBe(3);
		expect(conflictLine('{"note": "<<<<<<< HEAD"}')).toBeUndefined();
	});

	it('names the conflict and the redo commands for tasks.json', () => {
		const file = path.join(process.cwd(), '.taskgraph/tasks/tasks.json');
		const error = invalidJsonError(file, conflicted, new SyntaxError('bad'));

		expect(error.getUserMessage()).toBe(
			`${path.join('.taskgraph', 'tasks', 'tasks.json')} has a git merge conflict (line 3)`
		);
		expect(error.hint).toMatch(/init --merge-driver.*git checkout --merge/);
	});

	it('asks for a fix by hand where no merge driver works', () => {
		expect(conflictFix('.taskgraph/config.json')).toBe(
			'Resolve the conflict in the file, then try again'
		);
	});
});
