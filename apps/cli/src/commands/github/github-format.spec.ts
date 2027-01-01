/**
 * @fileoverview What the github command prints (#1148): `github status` as a
 * row per check, and counts that say "1 task", not "1 task(s)"
 */

import { stripVTControlCharacters } from 'node:util';
import type { PullPlan, PullResult, PushPlan, PushResult } from '@tm/core';
import { describe, expect, it } from 'vitest';
import {
	formatFlush,
	formatPlan,
	formatProgressSwitch,
	formatPullPlan,
	formatPullResult,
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
			tracker: 'GitHub',
			cli: 'gh',
			signInHint: 'Install the GitHub CLI, then run `gh auth login`',
			ghAvailable: true,
			repo: 'acme/app',
			linkedTasks: 2,
			unlinkedTasks: 3,
			progress: 'file',
			queued: 0
		});

		expect(plain(text)).toBe(
			[
				'✓ gh CLI  signed in',
				'✓ Repo    acme/app',
				'✓ Linked  2 of 5 tasks'
			].join('\n')
		);
	});

	it('names Jira, which needs no CLI, and how to sign in', () => {
		const text = formatStatus({
			tracker: 'Jira',
			signInHint: 'Set JIRA_EMAIL and JIRA_API_TOKEN',
			ghAvailable: false,
			repo: 'PROJ',
			linkedTasks: 1,
			unlinkedTasks: 0,
			progress: 'file',
			queued: 0
		});

		expect(plain(text)).toBe(
			[
				'✗ Jira     not signed in',
				'  Set JIRA_EMAIL and JIRA_API_TOKEN',
				'✓ Project  PROJ',
				'✓ Linked   1 of 1 task'
			].join('\n')
		);
	});

	it("says why a Jira project can't be opened, and what to check", () => {
		const text = formatStatus({
			tracker: 'Jira',
			signInHint: 'Set JIRA_EMAIL and JIRA_API_TOKEN',
			ghAvailable: true,
			repo: 'NOPE',
			repoProblem: { message: 'No such project', fix: 'Check jira.project' },
			linkedTasks: 0,
			unlinkedTasks: 1,
			progress: 'file',
			queued: 0
		});

		expect(plain(text)).toBe(
			[
				'✓ Jira     signed in',
				'✗ Project  No such project',
				'  Check jira.project',
				'– Linked   0 of 1 task'
			].join('\n')
		);
	});

	it('names glab and GitLab for a GitLab project', () => {
		const text = formatStatus({
			tracker: 'GitLab',
			cli: 'glab',
			cliInstalled: false,
			signInHint: 'Install the GitLab CLI, then run `glab auth login`',
			ghAvailable: false,
			repo: null,
			linkedTasks: 0,
			unlinkedTasks: 1,
			progress: 'file',
			queued: 0
		});

		expect(plain(text)).toBe(
			[
				'✗ glab CLI  not installed',
				'  Install the GitLab CLI, then run glab auth login',
				'– Linked    0 of 1 task'
			].join('\n')
		);
	});

	it('puts the fix under a failed check, and counts one task as one', () => {
		const text = formatStatus({
			tracker: 'GitHub',
			cli: 'gh',
			cliInstalled: true,
			signInHint: 'Run `gh auth login`, then try again',
			ghAvailable: false,
			repo: null,
			linkedTasks: 0,
			unlinkedTasks: 1,
			progress: 'file',
			queued: 0
		});

		// No Repo row: without gh it was never looked for
		expect(plain(text)).toBe(
			[
				'✗ gh CLI  not signed in',
				'  Run gh auth login, then try again',
				'– Linked  0 of 1 task'
			].join('\n')
		);
	});

	it('shows progress on GitHub and how to send what is queued', () => {
		const text = formatStatus({
			tracker: 'GitHub',
			cli: 'gh',
			signInHint: 'Install the GitHub CLI, then run `gh auth login`',
			ghAvailable: true,
			repo: 'acme/app',
			linkedTasks: 1,
			unlinkedTasks: 0,
			progress: 'github',
			queued: 2
		});

		expect(plain(text)).toContain(
			[
				'! Progress  on GitHub, 2 changes queued',
				'  Run taskgraph issues push --flush-only to send them'
			].join('\n')
		);
	});

	it('says how to name the repo when gh is signed in and finds none', () => {
		const text = formatStatus({
			tracker: 'GitHub',
			cli: 'gh',
			signInHint: 'Install the GitHub CLI, then run `gh auth login`',
			ghAvailable: true,
			repo: null,
			linkedTasks: 0,
			unlinkedTasks: 0,
			progress: 'file',
			queued: 0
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
			tracker: 'GitHub',
			cli: 'gh',
			signInHint: 'Install the GitHub CLI, then run `gh auth login`',
			ghAvailable: true,
			repo: 'acme/app\u001b[2J',
			linkedTasks: 0,
			unlinkedTasks: 0,
			progress: 'file',
			queued: 0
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

		expect(text).toContain('  1 conflict\n');
		expect(text).toContain(
			'1 task changed on both sides and keeps its local status\nRun taskgraph issues push to overwrite GitHub with it'
		);
	});

	it('names GitLab in a GitLab project', () => {
		const text = plain(
			formatPullPlan({ repo: 'acme/app', steps: [conflict('2')] }, 'GitLab')
		);

		expect(text).toContain('local blocked, GitLab done');
		expect(text).toContain('overwrite GitLab with it');
		expect(text).not.toContain('GitHub');
		expect(formatUpToDate(pushPlan([]), 'GitLab')).toBe(
			'GitLab is already up to date.'
		);
	});

	it('counts several conflicts as several', () => {
		const text = plain(
			formatPullPlan({
				repo: 'acme/app',
				steps: [conflict('2'), conflict('3')]
			})
		);

		expect(text).toContain('  2 conflicts\n');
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

describe('counts leave out the zeros', () => {
	const push: PushResult = {
		dryRun: false,
		plan: { repo: 'acme/app', steps: [], orphans: [] },
		created: 3,
		updated: 1,
		skipped: 4,
		closed: 0,
		blockedByAdded: 0,
		blockedByRemoved: 2,
		orphans: [],
		warnings: []
	};
	const pull: PullResult = {
		dryRun: false,
		plan: { repo: 'acme/app', steps: [] },
		applied: 0,
		synced: 2,
		conflicts: 1,
		skipped: 5,
		assigned: 0
	};

	it('says what a push did', () => {
		expect(plain(formatResult(push))).toBe(
			'✓ Created 3 issues, updated 1\n  blocked-by relationships: removed 2'
		);
	});

	it('says a push was complete when only the board changed', () => {
		const project = { added: 0, updated: 2, synced: true };

		expect(
			plain(
				formatResult({
					...push,
					created: 0,
					updated: 0,
					blockedByRemoved: 0,
					project
				})
			)
		).toBe('✓ Push complete\n  project board: fields set 2');
	});

	it('says what a pull did, and how many tasks conflict', () => {
		expect(plain(formatPullResult(pull))).toBe('✓ Synced 2 tasks · 1 conflict');
	});

	it('repeats nothing from the plan after a dry run', () => {
		expect(plain(formatResult({ ...push, dryRun: true }))).toBe(
			'Dry run, nothing written'
		);
		expect(plain(formatPullResult({ ...pull, dryRun: true }))).toBe(
			'Dry run, nothing written'
		);
	});

	it('says a plan has nothing in it', () => {
		expect(plain(formatPlan(push.plan))).toContain('  no tasks to sync');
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
		expect(plain(formatResult(result))).toBe('✓ Created 1 issue');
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

	it("names an imported task's issue once", () => {
		const text = plain(
			formatPullPlan({
				repo: 'acme/app',
				steps: [
					{
						action: 'apply',
						tag: 'master',
						taskId: '4',
						title: 'Fix login (#4)',
						issueNumber: 4,
						from: 'pending',
						to: 'done'
					}
				]
			})
		);

		expect(text).toContain('4 Fix login (#4)  pending -> done');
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

describe('formatProgressSwitch', () => {
	it('says what to commit after turning progress on GitHub on', () => {
		const text = formatProgressSwitch({
			mode: 'github',
			changed: ['.gitignore', '.taskgraph/tasks/tasks.json'],
			pulled: 1
		});

		expect(plain(text)).toBe(
			[
				'✓ Task progress now lives on GitHub',
				'  Pulled 1 change from GitHub',
				"Commit this so everyone's clone does the same:",
				'  git add .gitignore .taskgraph/tasks/tasks.json',
				"  git commit -m 'chore: keep task progress on GitHub'"
			].join('\n')
		);
	});

	it('says a re-run had nothing to do, and what never reached GitHub', () => {
		const text = formatProgressSwitch({ mode: 'file', changed: [], queued: 1 });

		expect(plain(text)).toBe(
			[
				'✓ Task progress already lives in tasks.json',
				'  1 change never reached GitHub; taskgraph issues push sends them',
				'Nothing to commit.'
			].join('\n')
		);
	});

	it('says why the pull was skipped', () => {
		const text = formatProgressSwitch({
			mode: 'github',
			changed: [],
			pullError: 'GitHub API error (503)'
		});

		expect(plain(text)).toContain(
			"Didn't pull from GitHub (GitHub API error (503)); run taskgraph issues pull later"
		);
	});
});

describe('formatFlush', () => {
	it('counts what was sent and what waits for push', () => {
		expect(plain(formatFlush({ sent: 2, queued: 1 }))).toBe(
			[
				'✓ Sent 2 queued changes to GitHub',
				'Still queued: 1 change to tasks with no issue yet; taskgraph issues push creates them'
			].join('\n')
		);
		expect(plain(formatFlush({ sent: 0, queued: 0 }))).toBe(
			'Nothing was queued.'
		);
	});
});
