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
	formatUpToDate,
	formatWarnings,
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

describe('formatWarnings (#1217)', () => {
	it('prints each warning on its own line, without terminal controls', () => {
		expect(
			plain(formatWarnings(['Milestone "v1\u001b[2J" is missing', 'Second']))
		).toBe('Warning: Milestone "v1" is missing\nWarning: Second');
	});

	it('leaves warnings out of the plan and the counts, which go to stdout', () => {
		const result: PushResult = {
			dryRun: false,
			plan: {
				repo: 'acme/app',
				steps: [],
				orphans: [],
				warnings: ['plan warning']
			},
			created: 1,
			updated: 0,
			skipped: 0,
			closed: 0,
			blockedByAdded: 0,
			blockedByRemoved: 0,
			orphans: [],
			warnings: ['plan warning', 'write warning']
		};

		expect(plain(formatPlan(result.plan))).not.toContain('Warning');
		expect(plain(formatResult(result))).toBe(
			['Push complete', '  created 1, updated 0, unchanged 0, closed 0'].join(
				'\n'
			)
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
			formatResult({
				...result,
				project: { added: 1, updated: 3, synced: true }
			})
		);

		expect(text).toContain('  project board: added 1, fields set 3');
	});

	// #1217: a skipped board must not read as one found in step
	it('says the board was not synced when push could not read it', () => {
		expect(
			plain(
				formatResult({
					...result,
					project: { added: 0, updated: 0, synced: false }
				})
			)
		).toContain('  project board: not synced (see warning)');
		expect(
			plain(
				formatResult({
					...result,
					project: { added: 1, updated: 1, synced: false }
				})
			)
		).toContain(
			'  project board: added 1, fields set 1, not fully synced (see warning)'
		);
	});

	it('prints no board line without one', () => {
		expect(plain(formatResult(result))).not.toContain('project board');
	});

	// #1218: the plan reads the board, so an in-step board is no write
	describe('in the plan', () => {
		const plan: PushPlan = {
			repo: 'acme/app',
			steps: [],
			orphans: [],
			projectBoard: true
		};

		it.each([
			[{ add: 0, status: 2, priority: 1 }, '2 Status and 1 Priority to set'],
			[{ add: 1, status: 1, priority: 0 }, '1 to add, 1 Status to set'],
			[{ add: 0, status: 0, priority: 0 }, 'up to date']
		])('shows %j as "%s"', (project, line) => {
			const withBoard = { ...plan, project };

			expect(plain(formatPlan(withBoard))).toContain(
				`  project board: ${line}`
			);
			expect(hasWrites(withBoard)).toBe(line !== 'up to date');
			expect(formatUpToDate(withBoard)).toBe('GitHub is already up to date.');
		});

		it('counts a board base to record as a write (#1228)', () => {
			expect(
				hasWrites({
					...plan,
					project: { add: 0, status: 0, priority: 0 },
					boardBases: 1
				})
			).toBe(true);
		});

		it('says the board was not synced when it could not be read', () => {
			expect(plain(formatPlan(plan))).toContain(
				'  project board: not synced (see warning)'
			);
			expect(hasWrites(plan)).toBe(false);
			expect(formatUpToDate(plan)).toBe('The issues are already up to date.');
		});
	});
});

describe('syncing against the last sync (#1227, #1228)', () => {
	it('lists an unchanged issue held open until its pull request merges', () => {
		const text = plain(
			formatPlan({
				repo: 'acme/app',
				orphans: [],
				steps: [
					{
						action: 'skip',
						tag: 'master',
						taskId: '2',
						title: 'Ship',
						issueNumber: 2,
						pullRequest: 20,
						reason: '#2 stays open until pull request #20 merges'
					}
				]
			})
		);

		expect(text).toContain(
			'skip   [master] 2 Ship -> #2 (#2 stays open until pull request #20 merges)'
		);
	});

	it('marks a status taken from a moved board card', () => {
		const text = plain(
			formatPullPlan({
				repo: 'acme/app',
				steps: [
					{
						action: 'apply',
						tag: 'master',
						taskId: '2',
						title: 'Ship',
						issueNumber: 2,
						from: 'pending',
						to: 'in-progress',
						card: 'In progress',
						issueStatus: 'pending'
					}
				]
			})
		);

		expect(text).toContain('pending -> in-progress (board)');
	});
});
