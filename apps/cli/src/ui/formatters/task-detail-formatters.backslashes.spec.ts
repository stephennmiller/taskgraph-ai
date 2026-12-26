/**
 * @fileoverview Backslashes in task text print as stored, so a regex, an
 * escape sequence or a Windows path reads as written (#1279)
 */

import { stripVTControlCharacters } from 'node:util';
import { createTask } from '@tm/core/testing';
import { describe, expect, it } from 'vitest';
import { formatTaskDetail } from './task-detail-formatters.js';

const plain = (text: string) => stripVTControlCharacters(text);

describe('formatTaskDetail with backslashes in task text', () => {
	it.each([false, true])('prints them as stored, rawText %s', (rawText) => {
		const description = 'Split on /\\r\\n|\\n/ keep C:\\temp\\new';
		const details = '**Match** /\\\\d+\\.\\d+/ in \\\\server and `a\\\\b`';
		const task = createTask({ id: 9, title: 'Split', description, details });

		const output = plain(formatTaskDetail(task, { width: 80, rawText }));

		expect(output).toContain(description);
		expect(output).toContain('/\\\\d+\\.\\d+/ in \\\\server and ');
		expect(output).toContain('a\\\\b');
	});

	it.each([false, true])(
		'keeps one that ends a line, rawText %s',
		(rawText) => {
			const details = 'Run:\ndocker run \\\n-it \\\nimage *now*';
			const task = createTask({ id: 9, title: 'Run', details });

			const output = plain(formatTaskDetail(task, { width: 80, rawText }));

			expect(output).toMatch(/docker run \\\n +-it \\\n +image/);
		}
	);

	it('drops the ones that converting HTML to markdown adds', () => {
		const task = createTask({
			id: 9,
			title: 'From the web app',
			details: '<p>Set MY_ENV_VAR in C:\\temp</p>'
		});

		expect(plain(formatTaskDetail(task, { width: 80 }))).toContain(
			'Set MY_ENV_VAR in C:\\temp'
		);
	});
});
