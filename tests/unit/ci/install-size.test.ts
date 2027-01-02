import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	measureInstall,
	parseBudgetMB
} from '../../../.github/scripts/check-install-size.mjs';

describe('parseBudgetMB', () => {
	it('defaults to 35 MB without an argument', () => {
		expect(parseBudgetMB(undefined)).toBe(35);
	});

	it('reads a number of MB', () => {
		expect(parseBudgetMB('200')).toBe(200);
		expect(parseBudgetMB('99.5')).toBe(99.5);
	});

	it.each(['150MB', 'abc', '', ' ', '0', '-5', 'Infinity'])(
		'rejects %j instead of passing every install',
		(arg) => {
			expect(() => parseBudgetMB(arg)).toThrow(/positive number/);
		}
	);
});

describe('measureInstall', () => {
	let root: string;

	const file = (relative: string, bytes: number) => {
		const path = join(root, relative);
		mkdirSync(join(path, '..'), { recursive: true });
		writeFileSync(path, Buffer.alloc(bytes));
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'install-size-'));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it('sums file sizes at any depth', () => {
		file('chalk/index.js', 100);
		file('@anthropic-ai/claude-code/bin/claude', 1000);

		expect(measureInstall(root)).toBe(1100);
	});

	it('counts a hard-linked file once', () => {
		file('a/bin', 300);
		mkdirSync(join(root, 'b'));
		linkSync(join(root, 'a/bin'), join(root, 'b/bin'));

		expect(measureInstall(root)).toBe(300);
	});
});
