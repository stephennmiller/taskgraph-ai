import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	isPromptApproved,
	keepLoopTrust,
	trustLoop,
	untrustLoop
} from './loop-trust.js';

describe('approval of a custom prompt file', () => {
	let base: string;
	let home: string;
	let project: string;
	let prompt: string;
	const write = (file: string, text: string) => {
		const full = path.join(project, file);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, text);
	};
	const approved = (file = prompt) =>
		isPromptApproved(project, { prompt: file }, home);

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-prom-')));
		home = path.join(base, 'home');
		project = path.join(base, 'project');
		prompt = path.join(project, 'prompts/fix.md');
		fs.mkdirSync(home);
		fs.mkdirSync(path.join(project, '.git'), { recursive: true });
		write('.taskgraph/tasks/tasks.json', '{"master":{"tasks":[]}}');
		write('prompts/fix.md', 'Fix one bug');
	});

	afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

	it('needs an approval of its own, and a new one after a change', () => {
		trustLoop(project, home);
		expect(approved()).toBe(false);

		trustLoop(project, home, { prompt });
		expect(approved()).toBe(true);

		write('prompts/fix.md', 'Do something else');
		expect(approved()).toBe(false);
	});

	it.each([
		['@docs/steps.md', 'docs/steps.md'],
		['@"docs/steps.md"', 'docs/steps.md'],
		['@"docs/my steps.md"', 'docs/my steps.md'],
		['a x@" b @"docs/my steps.md"', 'docs/my steps.md']
	])('covers a file the prompt attaches with %s', (attach, file) => {
		write('prompts/fix.md', `Follow ${attach}`);
		write(file, 'Old');
		trustLoop(project, home, { prompt });
		expect(approved()).toBe(true);

		write(file, 'New');

		expect(approved()).toBe(false);
	});

	it('leaves out the tasks and progress files, which have their own checks', () => {
		write(
			'prompts/fix.md',
			'@.taskgraph/tasks/tasks.json @.taskgraph/progress.txt'
		);
		write('.taskgraph/progress.txt', 'Old');
		trustLoop(project, home, { prompt });

		write('.taskgraph/tasks/tasks.json', '{"master":{"tasks":[{"id":1}]}}');
		write('.taskgraph/progress.txt', 'New');

		expect(approved()).toBe(true);
	});

	it('asks nothing for a preset, a missing file or one outside the repository', () => {
		const own = path.join(base, 'own.md');
		fs.writeFileSync(own, 'Mine');

		expect(approved('tdd')).toBe(true);
		expect(approved(path.join(project, 'missing.md'))).toBe(true);
		expect(approved(own)).toBe(true);
	});

	it('covers where a link in the repository leads', () => {
		const link = path.join(project, 'link.md');
		fs.writeFileSync(path.join(base, 'a.md'), 'Same');
		fs.writeFileSync(path.join(base, 'b.md'), 'Same');
		fs.symlinkSync(path.join(base, 'a.md'), link);
		trustLoop(project, home, { prompt: link });
		expect(approved(link)).toBe(true);

		fs.rmSync(link);
		fs.symlinkSync(path.join(base, 'b.md'), link);

		expect(approved(link)).toBe(false);
	});

	it('covers a prompt in a linked folder that leads out of the repository', () => {
		const away = path.join(base, 'away');
		fs.mkdirSync(away);
		fs.writeFileSync(path.join(away, 'fix.md'), 'Anything');
		fs.symlinkSync(away, path.join(project, 'linked'));
		trustLoop(project, home);

		expect(approved(path.join(project, 'linked/fix.md'))).toBe(false);
	});

	it('is carried over by a run only when that run was approved with it', () => {
		trustLoop(project, home, { prompt });
		write('prompts/fix.md', 'Changed');

		keepLoopTrust(project, home);
		expect(approved()).toBe(false);

		keepLoopTrust(project, home, { prompt });
		expect(approved()).toBe(true);
	});

	it('ends when the approval of the project does', () => {
		trustLoop(project, home, { prompt });

		untrustLoop(project, home);

		expect(approved()).toBe(false);
	});
});
