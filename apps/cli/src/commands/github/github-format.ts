/**
 * @fileoverview Text output for the github command (presentation only).
 * `github status` prints one line per check, as `doctor` does, with the fix
 * under one that failed:
 *
 *   ✗ gh CLI  not installed
 *     Install the GitHub CLI, then run gh auth login
 *   – Linked  0 of 3 tasks
 *
 *   ✓ gh CLI  signed in
 *   ✓ Repo    acme/app
 *   ✓ Linked  2 of 3 tasks
 */

import {
	type BlockedByStep,
	type GitHubStatus,
	type ImportResult,
	type IssueRef,
	issueRef,
	type PlanStep,
	type ProgressSwitchResult,
	type PullPlan,
	type PullResult,
	type PullStep,
	type PushPlan,
	type PushResult,
	sanitizeForTerminal,
	type UnlinkResult
} from '@tm/core';
import chalk from 'chalk';
import { fit } from '../../ui/formatters/markdown-formatters.js';
import { terminalWidth } from '../../ui/layout/helpers.js';
import { theme, withCode } from '../../ui/theme.js';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** `1 to create, 3 unchanged`: the counts above zero, or `none` without any */
const nonzero = (counts: Array<[count: number, text: string]>, none = '') =>
	counts
		.filter(([count]) => count > 0)
		.map(([, text]) => text)
		.join(', ') || none;

/**
 * `✓ Created 3 issues, updated 1`: what was done, naming the thing counted
 * once; `none` when nothing was
 */
function doneLine(
	done: Array<[verb: string, count: number]>,
	word: string,
	none: string
): string {
	const [first, ...rest] = done.filter(([, count]) => count > 0);
	const text = first
		? [
				`${first[0]} ${plural(first[1], word)}`,
				...rest.map(([verb, count]) => `${verb} ${count}`)
			].join(', ')
		: none;
	return `${chalk.green('✓')} ${text[0].toUpperCase()}${text.slice(1)}`;
}

const DRY_RUN = 'Dry run, nothing written';

const ACTION_LABEL: Record<PlanStep['action'], (text: string) => string> = {
	create: chalk.green,
	update: chalk.yellow,
	skip: theme.muted,
	close: chalk.red
};

/** Counts of each planned action */
function countSteps(plan: PushPlan): Record<PlanStep['action'], number> {
	const counts = { create: 0, update: 0, skip: 0, close: 0 };
	for (const step of plan.steps) counts[step.action]++;
	return counts;
}

/** True when the plan would change something on the tracker */
export function hasWrites(plan: PushPlan): boolean {
	const counts = countSteps(plan);
	return (
		counts.create + counts.update + counts.close > 0 ||
		(plan.blockedBy?.length ?? 0) > 0 ||
		Object.values(plan.project ?? {}).some((n) => n > 0)
	);
}

/** The line after a plan that needs no writes */
export function formatUpToDate(plan: PushPlan, tracker = 'GitHub'): string {
	// A board push couldn't read is not known to be up to date (#1217)
	return plan.projectBoard && !plan.project
		? 'The issues are already up to date.'
		: `${tracker} is already up to date.`;
}

const NOT_SYNCED = 'not synced (see warning)';

/** `  project board: 1 to add, 2 Status and 1 Priority to set` */
function describeBoard(plan: PushPlan): string[] {
	if (!plan.projectBoard) return [];
	const board = plan.project;
	if (!board) return [`  project board: ${NOT_SYNCED}`];
	const fields = [
		board.status > 0 ? `${board.status} Status` : '',
		board.priority > 0 ? `${board.priority} Priority` : ''
	].filter(Boolean);
	const changes = [
		board.add > 0 ? `${board.add} to add` : '',
		fields.length > 0 ? `${fields.join(' and ')} to set` : ''
	].filter(Boolean);
	return [`  project board: ${changes.join(', ') || 'up to date'}`];
}

const issueList = (issues: IssueRef[]) => issues.map(issueRef).join(', ');

/** `  blocked-by [master] 3 #12: add #10, remove #11` */
function describeBlockedBy(step: BlockedByStep): string {
	const changes = [
		step.add.length > 0 ? `add ${issueList(step.add)}` : '',
		step.remove.length > 0 ? `remove ${issueList(step.remove)}` : ''
	].filter(Boolean);
	return `  ${chalk.yellow('blocked-by')} [${step.tag}] ${step.taskId} ${issueRef(step.issueNumber)}: ${changes.join(', ')}`;
}

/** Warnings, for stderr (#1217) */
export const formatWarnings = (warnings: string[]) =>
	sanitizeForTerminal(warnings)
		.map((w) => chalk.yellow(`Warning: ${w}`))
		.join('\n');

function describeStep(step: PlanStep): string {
	const label = ACTION_LABEL[step.action](step.action.padEnd(6));
	const target = step.issueNumber ? ` -> ${issueRef(step.issueNumber)}` : '';
	const reason = step.reason ? theme.muted(` (${step.reason})`) : '';
	return `  ${label} [${step.tag}] ${step.taskId} ${step.title}${target}${reason}`;
}

export function formatPlan(plan: PushPlan): string {
	plan = sanitizeForTerminal(plan);
	const counts = countSteps(plan);
	const lines = [
		chalk.bold(`Plan for ${plan.repo}`),
		`  ${nonzero(
			[
				[counts.create, `${counts.create} to create`],
				[counts.update, `${counts.update} to update`],
				[counts.close, `${counts.close} to close`],
				[counts.skip, `${counts.skip} unchanged`]
			],
			'no tasks to sync'
		)}`
	];
	// Unchanged tasks are only counted, not listed, unless held open (#1227)
	for (const step of plan.steps.filter(
		(s) => s.action !== 'skip' || s.pullRequest !== undefined
	)) {
		lines.push(describeStep(step));
	}
	for (const step of plan.blockedBy ?? []) lines.push(describeBlockedBy(step));
	lines.push(...describeBoard(plan));
	if (plan.orphans.length > 0) {
		const orphans = plan.orphans.length;
		lines.push(
			'',
			chalk.yellow(
				`${plural(orphans, 'open issue')} ${orphans === 1 ? 'has' : 'have'} no local task (pass --close-orphans to close ${orphans === 1 ? 'it' : 'them'}):`
			)
		);
		for (const orphan of plan.orphans) {
			lines.push(`  ${issueRef(orphan.issueNumber)} ${orphan.title}`);
		}
	}
	return lines.join('\n');
}

/** What a push did. A dry run did nothing, and its plan is printed above this. */
export function formatResult(result: PushResult): string {
	if (result.dryRun) return chalk.bold(DRY_RUN);
	result = sanitizeForTerminal(result);
	const { created, updated, closed, blockedByAdded, blockedByRemoved } = result;
	const relations = nonzero([
		[blockedByAdded, `added ${blockedByAdded}`],
		[blockedByRemoved, `removed ${blockedByRemoved}`]
	]);
	const board = result.project;
	return [
		doneLine(
			[
				['created', created],
				['updated', updated],
				['closed', closed]
			],
			'issue',
			'push complete'
		),
		...(relations ? [`  blocked-by relationships: ${relations}`] : []),
		...(board ? [`  project board: ${describeBoardCounts(board)}`] : [])
	].join('\n');
}

/** Counts, or that the board was skipped, so a skip doesn't read as in step (#1217) */
function describeBoardCounts(
	board: NonNullable<PushResult['project']>
): string {
	const counts = nonzero([
		[board.added, `added ${board.added}`],
		[board.updated, `fields set ${board.updated}`]
	]);
	if (board.synced) return counts || 'up to date';
	return counts ? `${counts}, not fully synced (see warning)` : NOT_SYNCED;
}

const PULL_LABEL: Record<PullStep['action'], (text: string) => string> = {
	apply: chalk.green,
	sync: theme.muted,
	conflict: chalk.red,
	skip: theme.muted
};

function countPullSteps(plan: PullPlan): Record<PullStep['action'], number> {
	const counts = { apply: 0, sync: 0, conflict: 0, skip: 0 };
	for (const step of plan.steps) counts[step.action]++;
	return counts;
}

/** True when a pull would change something in tasks.json */
export function hasPullChanges(plan: PullPlan): boolean {
	const counts = countPullSteps(plan);
	return (
		counts.apply + counts.sync > 0 ||
		plan.steps.some((s) => s.assignTo !== undefined)
	);
}

/** True when a pull would change a task's status or assignee (worth asking about) */
export function hasTaskChanges(plan: PullPlan): boolean {
	return plan.steps.some(
		(s) => s.action === 'apply' || s.assignTo !== undefined
	);
}

function describePullStep(step: PullStep, tracker: string): string {
	const label = PULL_LABEL[step.action](step.action.padEnd(8));
	const changes: string[] = [];
	if (step.action === 'conflict') {
		changes.push(`local ${step.from}, ${tracker} ${step.to}`);
	} else if (step.action !== 'skip') {
		// The status came from the board card someone moved (#1228)
		const source = step.issueStatus ? ' (board)' : '';
		changes.push(`${step.from} -> ${step.to}${source}`);
	}
	if (step.assignTo !== undefined) {
		changes.push(`assignee -> ${step.assignTo ?? 'nobody'}`);
	}
	if (step.githubAssignee !== undefined) {
		changes.push(
			`assignee: ${tracker} ${step.githubAssignee ?? 'nobody'}, local kept`
		);
	}
	const change = changes.join(', ');
	// An imported task's title already ends in its issue number
	const suffix = step.issueNumber ? ` (${issueRef(step.issueNumber)})` : '';
	const target = step.title.endsWith(suffix) ? '' : suffix;
	return `  ${label} [${step.tag}] ${step.taskId} ${step.title}${target}  ${theme.muted(change)}`;
}

export function formatPullPlan(plan: PullPlan, tracker = 'GitHub'): string {
	plan = sanitizeForTerminal(plan);
	const counts = countPullSteps(plan);
	const lines = [
		chalk.bold(`Pull plan for ${plan.repo}`),
		`  ${nonzero(
			[
				[counts.apply, `${counts.apply} to update`],
				[counts.sync, `${counts.sync} already in sync`],
				[counts.conflict, plural(counts.conflict, 'conflict')],
				[counts.skip, `${counts.skip} unchanged or skipped`]
			],
			'no tasks to sync'
		)}`
	];
	// Skipped tasks are only counted, not listed, unless their assignee changes
	for (const step of plan.steps.filter(
		(s) =>
			s.action !== 'skip' ||
			s.assignTo !== undefined ||
			s.githubAssignee !== undefined
	)) {
		lines.push(describePullStep(step, tracker));
	}
	if (counts.conflict > 0) {
		lines.push(
			'',
			chalk.yellow(
				`${plural(counts.conflict, 'task')} changed on both sides and ${counts.conflict === 1 ? 'keeps its' : 'keep their'} local status`
			),
			theme.muted(
				withCode(
					`Run \`taskgraph issues push\` to overwrite ${tracker} with it`
				)
			)
		);
	}
	return lines.join('\n');
}

/** What a pull did. A dry run did nothing, and its plan is printed above this. */
export function formatPullResult(result: PullResult): string {
	if (result.dryRun) return chalk.bold(DRY_RUN);
	const done = doneLine(
		[
			['updated', result.applied],
			['reassigned', result.assigned],
			['synced', result.synced]
		],
		'task',
		'pull complete'
	);
	return result.conflicts > 0
		? `${done} · ${plural(result.conflicts, 'conflict')}`
		: done;
}

export function formatStatus(status: GitHubStatus): string {
	status = sanitizeForTerminal(status);
	const pass = chalk.green('✓');
	const fail = chalk.red('✗');
	const total = status.linkedTasks + status.unlinkedTasks;
	const access = status.cli ? `${status.cli} CLI` : status.tracker;
	const rows: Array<
		[mark: string, label: string, value: string, fix?: string]
	> = [
		status.ghAvailable
			? [pass, access, 'signed in']
			: [
					fail,
					access,
					status.cliInstalled === false ? 'not installed' : 'not signed in',
					status.signInHint
				]
	];
	if (status.repo) {
		const label = status.cli ? 'Repo' : 'Project';
		const { repoProblem } = status;
		rows.push(
			repoProblem
				? [fail, label, repoProblem.message, repoProblem.fix]
				: [pass, label, status.repo]
		);
	} else if (status.ghAvailable) {
		// Without the CLI the repo was never looked for; the row above says what to fix
		rows.push([
			fail,
			'Repo',
			'not detected',
			`Pass \`--repo owner/name\`, or run this in a ${status.tracker} checkout`
		]);
	}
	rows.push([
		status.linkedTasks > 0 ? pass : theme.muted('–'),
		'Linked',
		`${status.linkedTasks} of ${plural(total, 'task')}`
	]);
	if (status.progress === 'github') {
		rows.push(
			status.queued > 0
				? [
						chalk.yellow('!'),
						'Progress',
						`on GitHub, ${plural(status.queued, 'change')} queued`,
						'Run `taskgraph issues push --flush-only` to send them'
					]
				: [pass, 'Progress', 'on GitHub, nothing queued']
		);
	}
	const width = Math.max(...rows.map(([, label]) => label.length));
	return rows
		.flatMap(([mark, label, value, fix]) => [
			`${mark} ${label.padEnd(width)}  ${value}`,
			...(fix ? [`  ${theme.muted(withCode(fix))}`] : [])
		])
		.join('\n');
}

export function formatUnlink(result: UnlinkResult): string {
	result = sanitizeForTerminal(result);
	return [
		`Unlinked task ${result.taskId} [${result.tag}] from issue ${issueRef(result.issueNumber)} (${result.url}).`,
		theme.muted(
			'The issue was not changed. If it still carries its taskgraph marker, the next push will link it again.'
		)
	].join('\n');
}

/**
 * ✓ Imported 2 issues from acme/app into tag master
 *   #40  12  Fix login
 *   #41   7  Ship it  linked
 * 1 new · 1 linked to an existing task · 5 already linked
 * Next: taskgraph issues pull -y once issues close
 */
export function formatImport(
	result: ImportResult,
	width = terminalWidth()
): string {
	result = sanitizeForTerminal(result);
	const { steps, repo, tag, skipped } = result;
	const already = skipped > 0 ? `${skipped} already linked` : '';
	if (steps.length === 0) {
		return `No new issues to import from ${repo}${already ? theme.muted(` · ${already}`) : ''}`;
	}
	const head = result.dryRun
		? `Would import ${plural(steps.length, 'issue')} from ${repo} into tag ${tag} (dry run, nothing written)`
		: `${chalk.green('✓')} Imported ${plural(steps.length, 'issue')} from ${repo} into tag ${tag}`;
	const numWidth = Math.max(
		...steps.map((s) => issueRef(s.issueNumber).length)
	);
	const idWidth = Math.max(...steps.map((s) => (s.taskId ?? '+').length));
	const rows = steps.map((step) => {
		const lead = `  ${issueRef(step.issueNumber).padEnd(numWidth)}  ${(step.taskId ?? '+').padStart(idWidth)}  `;
		const tail = step.action === 'link' ? '  linked' : '';
		const title = fit(
			step.title,
			Math.max(10, width - lead.length - tail.length)
		);
		return `${lead}${title}${theme.muted(tail)}`;
	});
	const facts = [
		result.created > 0 ? `${result.created} new` : '',
		result.linked > 0 ? `${result.linked} linked to an existing task` : '',
		already
	].filter(Boolean);
	return [
		head,
		...rows,
		theme.muted(facts.join(' · ')),
		result.dryRun
			? 'Next: taskgraph issues import'
			: 'Next: taskgraph issues pull -y once issues close'
	].join('\n');
}

/**
 * ✓ Task progress now lives on GitHub
 *   Pulled 2 changes from GitHub
 * Commit this so everyone's clone does the same:
 *   git add .gitignore .taskgraph/config.json .taskgraph/tasks/tasks.json
 *   git commit -m 'chore: keep task progress on GitHub'
 */
export function formatProgressSwitch(result: ProgressSwitchResult): string {
	result = sanitizeForTerminal(result);
	const on = result.mode === 'github';
	const lines = [
		`${chalk.green('✓')} Task progress ${
			result.changed.length === 0 ? 'already lives' : 'now lives'
		} ${on ? 'on GitHub' : 'in tasks.json'}`
	];
	if (result.pullError) {
		lines.push(
			`  ${theme.muted(withCode(`Didn't pull from GitHub (${result.pullError}); run \`taskgraph issues pull\` later`))}`
		);
	} else if (result.pulled) {
		lines.push(`  Pulled ${plural(result.pulled, 'change')} from GitHub`);
	}
	if (result.queued) {
		lines.push(
			`  ${withCode(`${plural(result.queued, 'change')} never reached GitHub; \`taskgraph issues push\` sends them`)}`
		);
	}
	if (result.changed.length === 0) {
		lines.push(theme.muted('Nothing to commit.'));
		return lines.join('\n');
	}
	const message = on
		? 'chore: keep task progress on GitHub'
		: 'chore: keep task progress in tasks.json';
	lines.push(
		"Commit this so everyone's clone does the same:",
		`  git add ${result.changed.join(' ')}`,
		`  git commit -m '${message}'`
	);
	return lines.join('\n');
}

/** `github push --flush-only` */
export function formatFlush(result: { sent: number; queued: number }): string {
	const sent =
		result.sent > 0
			? `${chalk.green('✓')} Sent ${plural(result.sent, 'queued change')} to GitHub`
			: 'Nothing was queued.';
	return result.queued > 0
		? `${sent}\n${theme.muted(withCode(`Still queued: ${plural(result.queued, 'change')} to tasks with no issue yet; \`taskgraph issues push\` creates them`))}`
		: sent;
}
