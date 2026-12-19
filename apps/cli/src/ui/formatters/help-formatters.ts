/**
 * @fileoverview The `taskgraph --help` screen, e.g.
 *
 *   TaskGraph  AI task management for your coding agent
 *
 *   Daily workflow
 *     next                              Show the next task to work on
 *     show                              Show one task in detail
 *
 *   Run taskgraph <command> --help for a command's flags
 *   Agents: taskgraph prime prints task context and rules
 *
 * It replaces 8 boxed categories and 42 rows (3 for `list`, 5 for `models`)
 * whose columns added up to 110 and overflowed 80 columns. Flags live in
 * `taskgraph <command> --help`; this screen only says what each command is for.
 */

import chalk from 'chalk';
import { terminalWidth } from '../layout/helpers.js';
import { theme } from '../theme.js';
import {
	HOOKS_PLUGIN_NAME,
	PLUGIN_MARKETPLACE,
	PLUGIN_NAME
} from './init-summary-formatters.js';

export interface HelpRow {
	/** The command, plus a short hint for subcommands (`tags <add|use|…>`) */
	name: string;
	desc: string;
}

export interface HelpGroup {
	title: string;
	commands: readonly HelpRow[];
}

/**
 * One row per command, in the order a user reaches for them. Commands are
 * registered in two places (`help` in program.ts, the rest by
 * registerAllCommands), so this list is static rather than read from a
 * registry.
 *
 * Every command a user runs gets a row. Left out on purpose: `prime` (for
 * agents, named in the footer), the hidden `merge-driver` (git runs it)
 * and `log-todos` (the plugin runs it),
 * `help`, `update-subtask` (the help points at `note`
 * instead, #245), the old per-tag commands that `tags <…>` replaces, and the
 * hidden aliases of merged commands (#882).
 * program.spec.ts fails when a visible command has no row (#364).
 */
export const HELP_GROUPS: readonly HelpGroup[] = [
	{
		title: 'Daily workflow',
		commands: [
			{ name: 'go <prd>', desc: 'Plan a PRD into tasks and build them' },
			{ name: 'next', desc: 'Show the next task to work on' },
			{ name: 'show', desc: 'Show one task in detail' },
			{ name: 'list', desc: 'List tasks, filtered by status or tag' },
			{ name: 'set-status', desc: 'Change a task or subtask status' },
			{ name: 'add-task', desc: 'Add a task; --prompt has the AI write it' },
			{ name: 'loop', desc: 'Have Claude Code work through your tasks' }
		]
	},
	{
		title: 'Setup',
		commands: [
			{ name: 'init', desc: 'Set up TaskGraph in this project' },
			{ name: 'doctor', desc: 'Check that TaskGraph and Claude Code work' },
			{ name: 'upgrade', desc: 'Install the latest version of TaskGraph' },
			{ name: 'models', desc: 'View or change the AI models' },
			{ name: 'lang', desc: 'View or change the AI response language' },
			{ name: 'completion', desc: 'Install Tab completion for your shell' }
		]
	},
	{
		title: 'Create & update',
		commands: [
			{ name: 'parse-prd', desc: 'Generate tasks from a PRD' },
			{ name: 'generate', desc: 'Write a file for each task' },
			{ name: 'update', desc: 'Update one task, or --from an ID onwards' },
			{ name: 'note', desc: 'Log a progress note on a task, as written' },
			{ name: 'add-subtask', desc: 'Add a subtask, or make a task one' },
			{ name: 'remove-task', desc: 'Remove a task or subtask' },
			{ name: 'clear-subtasks', desc: 'Remove all subtasks from tasks' },
			{ name: 'sync-readme', desc: 'Export tasks to README.md' },
			{
				name: 'issues <push|pull|status|unlink>',
				desc: 'Sync tasks with GitHub or GitLab issues'
			}
		]
	},
	{
		title: 'Analyze & expand',
		commands: [
			{
				name: 'analyze-complexity',
				desc: 'Score complexity; --report shows it'
			},
			{ name: 'expand', desc: 'Break a task into subtasks' },
			{
				name: 'scope <up|down>',
				desc: 'Grow or shrink a task’s scope with AI'
			},
			{ name: 'research', desc: 'Ask a research question about the project' }
		]
	},
	{
		title: 'Organize',
		commands: [
			{
				name: 'tags <add|use|remove|rename|copy>',
				desc: 'List or manage tags'
			},
			{ name: 'graph', desc: 'Show tasks as a dependency tree' },
			{ name: 'why', desc: 'Explain why a task is blocked' },
			{ name: 'move', desc: 'Move tasks to another position or tag' },
			{
				name: 'archive <restore>',
				desc: 'Move finished tasks out, or restore one'
			},
			{ name: 'depend', desc: 'Add or --remove a dependency' },
			{
				name: 'fix-dependencies',
				desc: 'Fix invalid dependencies, or --check'
			},
			{
				name: 'format',
				desc: 'Rewrite tasks.json in the current layout'
			}
		]
	}
];

const INDENT = '  ';
const GAP = '  ';

const fit = (text: string, width: number) =>
	text.length > width ? `${text.slice(0, Math.max(1, width - 1))}…` : text;

/**
 * Format the help screen.
 *
 * @param width - Terminal width; descriptions are cut to fit on one line
 * @param hasProject - False outside a project: the screen then leads with
 *   `taskgraph init`, the only command that works there (#882)
 */
export function formatHelp(width = terminalWidth(), hasProject = true): string {
	const rows = HELP_GROUPS.flatMap((group) => group.commands);
	const nameWidth = Math.max(...rows.map((row) => row.name.length));
	const descWidth = Math.max(
		10,
		width - INDENT.length * 2 - nameWidth - GAP.length
	);

	const lines = [
		`${chalk.bold('TaskGraph')}  ${theme.muted('AI task management for your coding agent')}`
	];
	if (!hasProject) {
		lines.push(
			'',
			theme.muted('No project here yet. Start with ') +
				theme.brand('taskgraph init')
		);
	}

	for (const group of HELP_GROUPS) {
		lines.push('', theme.heading(group.title));
		for (const row of group.commands) {
			lines.push(
				`${INDENT}${theme.brand(row.name.padEnd(nameWidth))}${GAP}${theme.muted(fit(row.desc, descWidth))}`
			);
		}
	}

	lines.push(
		'',
		theme.muted('Run ') +
			theme.brand('taskgraph <command> --help') +
			theme.muted(' for a command’s flags'),
		// `prime` is for agents, not people, so it stays out of the groups (#195)
		theme.muted('Agents: ') +
			theme.brand('taskgraph prime') +
			theme.muted(' prints task context and rules'),
		theme.muted('The CLI works on its own. For Claude Code slash commands:'),
		`${INDENT}${theme.brand(`/plugin marketplace add ${PLUGIN_MARKETPLACE}`)}`,
		`${INDENT}${theme.brand(`/plugin install ${PLUGIN_NAME}`)}`,
		`${INDENT}${theme.brand(`/plugin install ${HOOKS_PLUGIN_NAME}`)}`
	);

	return lines.join('\n');
}
