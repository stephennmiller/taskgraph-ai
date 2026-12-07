/**
 * @fileoverview What the github command prints (#1148): `github status` as a
 * row per check, and counts that say "1 task", not "1 task(s)"
 */

import { stripVTControlCharacters } from 'node:util';
import type { PullPlan, PushPlan, PushResult } from '@tm/core';
import { describe, expect, it } from 'vitest';
import {
	formatPlan,
	formatPullPlan,
	formatResult,
	formatStatus,
	hasWrites
} from './github-format.js';

const plain = (text: string) => stripVTControlCharacters(text);

describe('formatStatus', () => {
	it('prints a row per check, with the linked tasks out of all of them', () => {
		const text = formatStatus({
			ghAvailable: true,
			repo: 'acme/app',
			linkedTasks: 2,
			unlinkedTasks: 3
		});

		expect(plain(text)).toBe(
			[
				'✓ gh CLI  signed in',
				'✓ Repo    acme/app',
				'✓ Linked  2 of 5 tasks'
			].join('\n')
		);
	});

	it('puts the fix under a failed check, and counts one task as one', () => {
		const text = formatStatus({
			ghAvailable: false,
			repo: null,
			linkedTasks: 0,
			unlinkedTasks: 1
		});

		// No Repo row: without gh it was never looked for
		expect(plain(text)).toBe(
			[
				'✗ gh CLI  not available',
				'  Install the GitHub CLI, then run gh auth login',
				'– Linked  0 of 1 task'
			].join('\n')
		);
	});

	it('says how to name the repo when gh is signed in and finds none', () => {
		const text = formatStatus({
			ghAvailable: true,
			repo: null,
			linkedTasks: 0,
			unlinkedTasks: 0
		});

		expect(plain(text)).toBe(
			[
				'✓ gh CLI  signed in',
				'✗ Repo    not detected',
				'  Pass --repo owner/name, or run this in a GitHub checkout',
				'– Linked  0 of 0 tasks'
			].join('\n')
		);
	});

	it('removes escape sequences from the repo name', () => {
		const text = formatStatus({
			ghAvailable: true,
			repo: 'acme/app\u001b[2J',
			linkedTasks: 0,
			unlinkedTasks: 0
		});

		expect(text).not.toContain('\u001b[2J');
	});
});

describe('plurals in the push and pull plans', () => {
	const conflict = (taskId: string): PullPlan['steps'][number] => ({
		action: 'conflict',
		tag: 'master',
		taskId,
		title: 'Second',
		issueNumber: 2,
		from: 'blocked',
		to: 'done'
	});
	const orphan = (issueNumber: number) => ({
		issueNumber,
		url: 'u',
		title: 'Gone'
	});
	const pushPlan = (orphans: PushPlan['orphans']): PushPlan => ({
		repo: 'acme/app',
		steps: [],
		orphans
	});

	it('counts one conflict as one, on lines that fit 80 columns', () => {
		const text = plain(
			formatPullPlan({ repo: 'acme/app', steps: [conflict('2')] })
		);

		expect(text).toContain('1 conflict,');
		expect(text).toContain(
			'1 task changed on both sides and keeps its local status\nRun taskgraph github push to overwrite GitHub with it'
		);
	});

	it('counts several conflicts as several', () => {
		const text = plain(
			formatPullPlan({
				repo: 'acme/app',
				steps: [conflict('2'), conflict('3')]
			})
		);

		expect(text).toContain('2 conflicts,');
		expect(text).toContain(
			'2 tasks changed on both sides and keep their local status'
		);
	});

	it('counts one orphaned issue as one, and several as several', () => {
		expect(plain(formatPlan(pushPlan([orphan(9)])))).toContain(
			'1 open issue has no local task (pass --close-orphans to close it):'
		);
		expect(plain(formatPlan(pushPlan([orphan(9), orphan(10)])))).toContain(
			'2 open issues have no local task (pass --close-orphans to close them):'
		);
	});
});

describe('formatResult', () => {
	it('prints each warning under the counts, without terminal controls', () => {
		const text = formatResult({
			dryRun: false,
			plan: { repo: 'acme/app', steps: [], orphans: [] },
			created: 1,
			updated: 0,
			skipped: 0,
			closed: 0,
			blockedByAdded: 0,
			blockedByRemoved: 0,
			orphans: [],
			warnings: ['Milestone "v1\u001b[2J" is missing']
		});

		expect(plain(text)).toBe(
			[
				'Push complete',
				'  created 1, updated 0, unchanged 0, closed 0',
				'Warning: Milestone "v1" is missing'
			].join('\n')
		);
	});
});

describe('blocked-by relationships (#1186)', () => {
	const plan: PushPlan = {
		repo: 'acme/app',
		steps: [],
		orphans: [],
		blockedBy: [
			{ tag: 'master', taskId: '3', issueNumber: 12, add: [10], remove: [11] }
		]
	};

	it('lists each issue whose blockers change, and counts it as a write', () => {
		expect(plain(formatPlan(plan))).toContain(
			'  blocked-by [master] 3 #12: add #10, remove #11'
		);
		expect(hasWrites(plan)).toBe(true);
	});

	it('prints the plan warning once, and a warning from the write in the result', () => {
		const planWarning = 'issue dependencies unavailable';
		const result: PushResult = {
			dryRun: false,
			plan: { ...plan, blockedBy: undefined, warnings: [planWarning] },
			created: 0,
			updated: 0,
			skipped: 0,
			closed: 0,
			blockedByAdded: 1,
			blockedByRemoved: 0,
			orphans: [],
			warnings: [planWarning, 'write failed']
		};

		expect(plain(formatPlan(result.plan))).toContain(`Warning: ${planWarning}`);
		const text = plain(formatResult(result));
		expect(text).toContain('  blocked-by relationships: added 1, removed 0');
		expect(text).toContain('Warning: write failed');
		expect(text).not.toContain(planWarning);
	});
});

describe('project board (#1191)', () => {
	const result: PushResult = {
		dryRun: false,
		plan: { repo: 'acme/app', steps: [], orphans: [] },
		created: 0,
		updated: 0,
		skipped: 2,
		closed: 0,
		blockedByAdded: 0,
		blockedByRemoved: 0,
		orphans: [],
		warnings: []
	};

	it('counts the board changes when a board is configured', () => {
		const text = plain(
			formatResult({ ...result, project: { added: 1, updated: 3 } })
		);

		expect(text).toContain('  project board: added 1, fields set 3');
	});

	it('prints no board line without one', () => {
		expect(plain(formatResult(result))).not.toContain('project board');
	});

	it('counts a configured board as a write, so an in-sync push still runs', () => {
		const plan: PushPlan = { repo: 'acme/app', steps: [], orphans: [] };

		expect(hasWrites(plan)).toBe(false);
		expect(hasWrites({ ...plan, projectBoard: true })).toBe(true);
	});
});
