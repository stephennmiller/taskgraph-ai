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

	it.each([
		["open '/srv/o'brien/a.json'", "Can't open /srv/o'brien/a.json"],
		["rename '/srv/a.tmp' -> '/srv/a.json'", "Can't replace /srv/a.tmp"]
	])('reads the path from %s', (call, start) => {
		expect(
			describePermissionError(new Error(`EACCES: permission denied, ${call}`))
				?.message
		).toBe(`${start}: permission denied`);
	});

	it('names the file being saved, not its temp file', () => {
		expect(
			describePermissionError(
				new Error(
					"EACCES: permission denied, open '/srv/config.json.taskgraph-12-c9f74accba72.tmp'"
				)
			)?.message
		).toBe("Can't write to /srv/config.json: permission denied");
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

	it('quotes a path the shell would split or run', () => {
		expect(conflictFix("/a b/$(x)/o'c/.taskgraph/tasks/tasks.json")).toContain(
			"--merge '/a b/$(x)/o'\\''c/.taskgraph/tasks/tasks.json'"
		);
	});

	it('asks for a fix by hand where no merge driver works', () => {
		expect(conflictFix('.taskgraph/config.json')).toBe(
			'Resolve the conflict in the file, then try again'
		);
	});
});
