/**
 * @fileoverview Centralized Command Registry
 * Provides a single location for registering all CLI commands
 */

import type { Command } from 'commander';

import { AddSubtaskCommand } from './commands/add-subtask.command.js';
import { AddTaskCommand } from './commands/add-task.command.js';
import { AnalyzeComplexityCommand } from './commands/analyze-complexity.command.js';
import { ArchiveCommand } from './commands/archive.command.js';
import { CompletionCommand } from './commands/completion.command.js';
import { ComplexityReportCommand } from './commands/complexity-report.command.js';
import {
	AddDependencyCommand,
	DependCommand,
	FixDependenciesCommand,
	RemoveDependencyCommand,
	ValidateDependenciesCommand
} from './commands/dependency.command.js';
import { DoctorCommand } from './commands/doctor.command.js';
import { ExpandCommand } from './commands/expand.command.js';
import { FormatCommand } from './commands/format.command.js';
import { GenerateCommand } from './commands/generate.command.js';
import { GithubCommand } from './commands/github/github.command.js';
import { GoCommand } from './commands/go.command.js';
import { GraphCommand } from './commands/graph.command.js';
import { InitCommand } from './commands/init.command.js';
import { LangCommand } from './commands/lang.command.js';
// Import all commands
import { ListTasksCommand } from './commands/list.command.js';
import { LogTodosCommand } from './commands/log-todos.command.js';
import { LoopCommand } from './commands/loop.command.js';
import { MergeDriverCommand } from './commands/merge-driver.command.js';
import { ModelsCommand } from './commands/models/models.command.js';
import { MoveCommand } from './commands/move.command.js';
import { NextCommand } from './commands/next.command.js';
import { NoteCommand } from './commands/note.command.js';
import { ParsePrdCommand } from './commands/parse-prd.command.js';
import { PrimeCommand } from './commands/prime.command.js';
import {
	ClearSubtasksCommand,
	RemoveSubtaskCommand,
	RemoveTaskCommand
} from './commands/removal.command.js';
import { ResearchCommand } from './commands/research.command.js';
import {
	ScopeCommand,
	ScopeDownCommand,
	ScopeUpCommand
} from './commands/scope.command.js';
import { SetStatusCommand } from './commands/set-status.command.js';
import { ShowCommand } from './commands/show.command.js';
import { SyncReadmeCommand } from './commands/sync-readme.command.js';
import { TagsCommand } from './commands/tags.command.js';
import { UpdateSubtaskCommand } from './commands/update-subtask.command.js';
import {
	UpdateCommand,
	UpdateTaskCommand
} from './commands/update-task.command.js';
import { UpgradeCommand } from './commands/upgrade.command.js';
import { WhyCommand } from './commands/why.command.js';

/**
 * Command metadata for registration
 */
export interface CommandMetadata {
	name: string;
	description: string;
	commandClass: typeof Command;
	/** Left out of help and Tab completion (run by tools, not people) */
	hidden?: boolean;
}

/**
 * Registry of all available commands
 */
export class CommandRegistry {
	/**
	 * All available commands with their metadata
	 */
	private static commands: CommandMetadata[] = [
		// Task Management Commands
		{
			name: 'list',
			description: 'List tasks, filtered by status or tag',
			commandClass: ListTasksCommand as any
		},
		{
			name: 'show',
			description: 'Show one task in detail',
			commandClass: ShowCommand as any
		},
		{
			name: 'next',
			description: 'Show the next task to work on',
			commandClass: NextCommand as any
		},
		{
			name: 'graph',
			description: 'Show tasks as a dependency tree',
			commandClass: GraphCommand as any
		},
		{
			name: 'why',
			description: 'Explain why a task is blocked',
			commandClass: WhyCommand as any
		},
		{
			name: 'archive',
			description: 'Move finished tasks out, or restore one',
			commandClass: ArchiveCommand as any
		},
		{
			name: 'set-status',
			description: 'Change a task or subtask status',
			commandClass: SetStatusCommand as any
		},
		{
			name: 'add-subtask',
			description: 'Add a subtask, or make a task one',
			commandClass: AddSubtaskCommand as any
		},
		{
			name: 'move',
			description: 'Move tasks to another position or tag',
			commandClass: MoveCommand as any
		},
		{
			name: 'add-task',
			description: 'Add a task; --prompt has the AI write it',
			commandClass: AddTaskCommand as any
		},
		{
			name: 'expand',
			description: 'Break a task into subtasks',
			commandClass: ExpandCommand as any
		},
		{
			name: 'parse-prd',
			description: 'Generate tasks from a PRD',
			commandClass: ParsePrdCommand as any
		},
		{
			name: 'scope',
			description: 'Grow or shrink a task’s scope with AI',
			commandClass: ScopeCommand as any
		},
		// Hidden aliases kept so scripts keep working (#882)
		{
			name: 'scope-up',
			description: 'Alias of scope <ids> up',
			commandClass: ScopeUpCommand as any,
			hidden: true
		},
		{
			name: 'scope-down',
			description: 'Alias of scope <ids> down',
			commandClass: ScopeDownCommand as any,
			hidden: true
		},
		{
			name: 'research',
			description: 'Ask a research question about the project',
			commandClass: ResearchCommand as any
		},
		{
			name: 'update-subtask',
			description: 'Have the AI append a timestamped note to a subtask',
			commandClass: UpdateSubtaskCommand as any
		},
		{
			name: 'update',
			description: 'Update one task, or --from an ID onwards',
			commandClass: UpdateCommand as any
		},
		{
			name: 'update-task',
			description: 'Alias of update <id>',
			commandClass: UpdateTaskCommand as any,
			hidden: true
		},
		{
			name: 'note',
			description: 'Log a progress note on a task, as written',
			commandClass: NoteCommand as any
		},
		{
			name: 'analyze-complexity',
			description: 'Score complexity; --report shows it',
			commandClass: AnalyzeComplexityCommand as any
		},
		{
			name: 'complexity-report',
			description: 'Alias of analyze-complexity --report',
			commandClass: ComplexityReportCommand as any,
			hidden: true
		},
		{
			name: 'depend',
			description: 'Add or --remove a dependency',
			commandClass: DependCommand as any
		},
		{
			name: 'fix-dependencies',
			description: 'Fix invalid dependencies, or --check',
			commandClass: FixDependenciesCommand as any
		},
		{
			name: 'format',
			description: 'Rewrite tasks.json in the current layout',
			commandClass: FormatCommand as any
		},
		// Hidden aliases kept so scripts keep working (#882)
		{
			name: 'add-dependency',
			description: 'Alias of depend',
			commandClass: AddDependencyCommand as any,
			hidden: true
		},
		{
			name: 'remove-dependency',
			description: 'Alias of depend --remove',
			commandClass: RemoveDependencyCommand as any,
			hidden: true
		},
		{
			name: 'validate-dependencies',
			description: 'Alias of fix-dependencies --check',
			commandClass: ValidateDependenciesCommand as any,
			hidden: true
		},
		{
			name: 'remove-task',
			description: 'Remove a task or subtask',
			commandClass: RemoveTaskCommand as any
		},
		{
			name: 'remove-subtask',
			description: 'Alias of remove-task <subtask>',
			commandClass: RemoveSubtaskCommand as any,
			hidden: true
		},
		{
			name: 'clear-subtasks',
			description: 'Remove all subtasks from tasks',
			commandClass: ClearSubtasksCommand as any
		},
		{
			name: 'loop',
			description: 'Have Claude Code work through your tasks',
			commandClass: LoopCommand as any
		},
		{
			name: 'go',
			description: 'Plan a PRD into tasks and build them',
			commandClass: GoCommand as any
		},
		{
			name: 'prime',
			description: 'Print task context and workflow rules for a coding agent',
			commandClass: PrimeCommand as any
		},
		{
			name: 'tags',
			description: 'List or manage tags',
			commandClass: TagsCommand as any
		},
		{
			name: 'generate',
			description: 'Write a file for each task',
			commandClass: GenerateCommand as any
		},
		{
			name: 'sync-readme',
			description: 'Export tasks to README.md',
			commandClass: SyncReadmeCommand as any
		},
		{
			name: 'models',
			description: 'View or change the AI models',
			commandClass: ModelsCommand as any
		},
		{
			name: 'lang',
			description: 'View or change the AI response language',
			commandClass: LangCommand as any
		},
		{
			name: 'issues',
			description: 'Sync tasks with GitHub or GitLab issues',
			commandClass: GithubCommand as any
		},
		{
			name: 'doctor',
			description: 'Check that TaskGraph and Claude Code work',
			commandClass: DoctorCommand as any
		},
		{
			name: 'upgrade',
			description: 'Install the latest version of TaskGraph',
			commandClass: UpgradeCommand as any
		},
		{
			name: 'completion',
			description: 'Install Tab completion for your shell',
			commandClass: CompletionCommand as any
		},
		{
			name: 'log-todos',
			description:
				"Log Claude Code's finished todo list on the task in progress (the plugin runs it)",
			commandClass: LogTodosCommand as any,
			hidden: true
		},
		{
			name: 'merge-driver',
			description:
				'Git merge driver for tasks.json and archive.json (git runs it)',
			commandClass: MergeDriverCommand as any,
			hidden: true
		},
		{
			name: 'init',
			description: 'Set up TaskGraph in this project',
			commandClass: InitCommand as any
		}
	];

	/**
	 * Register all commands on a program instance
	 * @param program - Commander program to register commands on
	 */
	static registerAll(program: Command): void {
		for (const cmd of this.commands) {
			this.registerCommand(program, cmd);
		}
	}

	/**
	 * Register a single command
	 * @param program - Commander program to register the command on
	 * @param metadata - Command metadata
	 */
	private static registerCommand(
		program: Command,
		metadata: CommandMetadata
	): void {
		const CommandClass = metadata.commandClass as any;

		// Use the static registration method that all commands have
		if (CommandClass.registerOn) {
			CommandClass.registerOn(program);
		} else if (CommandClass.register) {
			CommandClass.register(program);
		} else {
			// Fallback to creating instance and adding
			const instance = new CommandClass();
			program.addCommand(instance, { hidden: metadata.hidden === true });
		}
	}

	/**
	 * Get command metadata by name
	 * @param name - Name of the command
	 */
	static getCommand(name: string): CommandMetadata | undefined {
		return this.commands.find((cmd) => cmd.name === name);
	}
}

/**
 * Convenience function to register all CLI commands
 * @param program - Commander program instance
 */
export function registerAllCommands(program: Command): void {
	CommandRegistry.registerAll(program);
}
