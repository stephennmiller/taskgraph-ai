import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	installMergeDriver,
	MERGE_DRIVER_ATTRIBUTES
} from './merge-driver-files.js';
import { takeMergeDriverOffer } from './merge-driver-offer.js';

describe('takeMergeDriverOffer', () => {
	let root: string;
	const file = (name: string) => path.join(root, name);
	const state = () =>
		JSON.parse(fs.readFileSync(file('.taskgraph/state.json'), 'utf8'));

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-driver-offer-'));
		execFileSync('git', ['init', '-q'], { cwd: root });
		fs.mkdirSync(file('.taskgraph/tasks'), { recursive: true });
		fs.writeFileSync(file('.taskgraph/config.json'), '{}');
		fs.writeFileSync(file('.taskgraph/tasks/tasks.json'), '{}');
		fs.writeFileSync(
			file('.gitattributes'),
			MERGE_DRIVER_ATTRIBUTES.join('\n')
		);
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('offers once in a clone without the driver, keeping the rest of state.json', async () => {
		fs.writeFileSync(file('.taskgraph/state.json'), '{"currentTag":"api"}');

		expect(await takeMergeDriverOffer(0, root)).toBe(true);
		expect(state()).toEqual({ currentTag: 'api', mergeDriverChecked: true });
		expect(await takeMergeDriverOffer(0, root)).toBe(false);
	});

	it('offers in a fresh clone that has no state.json', async () => {
		expect(await takeMergeDriverOffer(0, root)).toBe(true);
	});

	it('says nothing when the command wrote no tasks, and asks again later', async () => {
		expect(await takeMergeDriverOffer(Date.now() + 60_000, root)).toBe(false);
		expect(await takeMergeDriverOffer(0, root)).toBe(true);
	});

	it('says nothing in a clone that has the driver', async () => {
		installMergeDriver(root, 'taskgraph merge-driver %O %A %B %P');

		expect(await takeMergeDriverOffer(0, root)).toBe(false);
	});

	it('says nothing, and writes nothing, in a project that does not use the driver', async () => {
		fs.rmSync(file('.gitattributes'));

		expect(await takeMergeDriverOffer(0, root)).toBe(false);
		expect(fs.existsSync(file('.taskgraph/state.json'))).toBe(false);
	});

	it('never fails the command that ran', async () => {
		fs.writeFileSync(file('.taskgraph/state.json'), '{broken');

		expect(await takeMergeDriverOffer(0, root)).toBe(false);
	});
});
