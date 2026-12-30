import { stripVTControlCharacters } from 'node:util';
import type { LoopResult, NothingReady, ParallelLoopResult } from '@tm/core';
import { describe, expect, it } from 'vitest';
import { formatLoopSummary } from './loop-formatters.js';
import {
	formatNothingReady,
	formatOutageNext
} from './loop-stop-formatters.js';
import { formatParallelSummary } from './parallel-loop-formatters.js';

type Blocker = Extract<NothingReady, { reason: 'waiting' }>['blocker'];

const lines = (blocker: Partial<Blocker>, tag?: string) =>
	formatNothingReady(
		{
			reason: 'waiting',
			blocker: { id: '1', kind: 'review', waiting: [], ...blocker }
		},
		tag,
		200
	).map(stripVTControlCharacters);

describe('formatNothingReady', () => {
	it('points an empty project at a PRD or a first task', () => {
		expect(
			formatNothingReady({ reason: 'empty' }).map(stripVTControlCharacters)
		).toEqual([
			'There are no tasks yet',
			"Next: taskgraph go <prd>, or taskgraph add-task --title='<title>' -d '<what>'"
		]);
	});

	it.each([
		[
			{ status: 'review', kind: 'review', waiting: ['2', '3'] },
			'Task 1 is in review; 2 tasks wait on it',
			'Next: check it, then taskgraph set-status --id=1 --status=done'
		],
		[
			{ status: 'blocked', kind: 'stalled', waiting: ['2'] },
			'Task 1 is blocked; task 2 waits on it',
			'Next: taskgraph show 1, then taskgraph set-status --id=1 --status=pending'
		],
		[
			{ id: '9', kind: 'missing', waiting: ['2'] },
			"Task 2 waits on task 9, which doesn't exist",
			'Next: taskgraph fix-dependencies'
		],
		[
			{ kind: 'cycle', cycle: ['1', '2'], waiting: ['2'] },
			'Tasks 1, 2 wait on each other',
			'Next: taskgraph why 1'
		],
		[
			{ status: 'in-progress', kind: 'in-progress', claimedBy: 'ana' },
			'Task 1 is in progress, claimed by ana',
			'Next: if nobody is on it, taskgraph set-status --id=1 --status=pending'
		]
	] as [Partial<Blocker>, string, string][])(
		'names what to act on: %o',
		(blocker, why, next) => {
			expect(lines(blocker)).toEqual([why, next]);
		}
	);

	it('keeps --tag in the command and escape codes out of the text', () => {
		const text = formatNothingReady(
			{
				reason: 'waiting',
				blocker: { id: '1\x1b[2J', kind: 'review', waiting: [] }
			},
			'auth',
			200
		).join('\n');

		expect(text).not.toContain('\x1b[2J');
		expect(stripVTControlCharacters(text)).toContain(
			'--id=1 --status=done --tag=auth'
		);
	});
});

describe('after an outage', () => {
	it.each([
		['limit', {}, 'run X again once the limit resets'],
		['unavailable', {}, 'run X again once the Claude API is back'],
		['account', {}, 'sort that out with your Claude account, then X'],
		['sign-in', {}, 'run claude and sign in with /login, then X'],
		['sign-in', { sandbox: true }, 'run X again to sign in'],
		[
			'sign-in',
			{ container: true },
			'set a working CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY, then X'
		]
	] as const)('says how to carry on: %s %o', (outage, where, next) => {
		expect(stripVTControlCharacters(formatOutageNext(outage, 'X', where))).toBe(
			`Next: ${next}`
		);
	});

	it('ends the summary with it, the error printed once', () => {
		const result: LoopResult = {
			iterations: [],
			totalIterations: 1,
			tasksCompleted: 0,
			finalStatus: 'error',
			errorMessage: 'Limit hit',
			outage: 'limit'
		};

		expect(
			stripVTControlCharacters(
				formatLoopSummary(result, new Set(['Limit hit']))
			)
		).toBe(
			'✗ Loop failed · 0 tasks completed in 1 iteration\nNext: run taskgraph loop again once the limit resets'
		);
	});

	it('names the parallel command to rerun', () => {
		const result: ParallelLoopResult = {
			tasks: [
				{
					id: '1',
					title: 'One',
					branch: 'b',
					worktree: '/repo/w',
					logFile: '/repo/w.log',
					state: 'failed',
					startedAt: 0,
					error: 'Limit hit',
					outcome: 'failed'
				}
			],
			readyCount: 1,
			skippedIds: [],
			heldBackIds: [],
			aborted: false,
			waves: 1,
			outage: 'limit'
		};

		expect(
			stripVTControlCharacters(
				formatParallelSummary(result, { projectRoot: '/repo', parallel: 2 })
			).split('\n')
		).toEqual([
			'✗ 1 task failed',
			'  1  failed: Limit hit · w.log',
			'Next: run taskgraph loop --parallel 2 --merge again once the limit resets'
		]);
	});
});
