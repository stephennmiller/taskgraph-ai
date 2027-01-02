/**
 * The PostToolUse hook for ExitPlanMode: once the user approves a plan, it
 * asks Claude to save one with several parts as tasks. It answers with the
 * JSON Claude Code reads, and only for that tool in a TaskGraph project.
 */

import {
	fakeCli,
	hookInput,
	planApproved,
	project,
	removeTempDirs,
	runHook,
	tempDir
} from './hook-helpers.js';

afterAll(removeTempDirs);

describe('plugin approved plan hook', () => {
	const approved = hookInput({
		hook_event_name: 'PostToolUse',
		tool_name: 'ExitPlanMode',
		tool_input: {},
		tool_response: { plan: '# Plan\n1. Build A\n2. Build B' }
	});

	it('asks Claude to save the plan as tasks, as hook JSON', () => {
		const result = runHook(planApproved, project('tg-plan-'), fakeCli(''), {
			input: approved
		});

		expect(result.status).toBe(0);
		const { hookSpecificOutput } = JSON.parse(result.stdout);
		expect(hookSpecificOutput.hookEventName).toBe('PostToolUse');
		expect(hookSpecificOutput.additionalContext).toContain(
			'taskgraph add-task --help'
		);
	});

	it('stays quiet for another tool, even one whose text names ExitPlanMode', () => {
		const result = runHook(planApproved, project('tg-plan-'), fakeCli(''), {
			input: hookInput({
				tool_name: 'Write',
				tool_input: { content: '"tool_name":"ExitPlanMode"' }
			})
		});

		expect(result.stdout + result.stderr).toBe('');
		expect(result.status).toBe(0);
	});

	it('stays quiet outside a TaskGraph project and without the CLI', () => {
		const outside = runHook(planApproved, tempDir('tg-none-'), fakeCli(''), {
			input: approved
		});
		const noCli = runHook(
			planApproved,
			project('tg-plan-'),
			tempDir('tg-nocli-'),
			{ input: approved }
		);

		expect(outside.stdout + noCli.stdout).toBe('');
		expect([outside.status, noCli.status]).toEqual([0, 0]);
	});
});
