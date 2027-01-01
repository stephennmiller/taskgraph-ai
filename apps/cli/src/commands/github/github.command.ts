/**
 * @fileoverview Github command - push tasks to GitHub Issues
 * Thin presentation layer over tmCore.github
 */

import path from 'node:path';
import {
	createTmCore,
	neutralizeTaskData,
	type PullOptions,
	type PushOptions,
	type PushResult,
	type TmCore
} from '@tm/core';
import { Argument, Command, Option } from 'commander';
import { createSpinner } from '../../ui/spinner.js';
import { confirm } from '../../utils/confirm.js';
import { displayError } from '../../utils/error-handler.js';
import { formatJson } from '../../utils/json-output.js';
import { getProjectRoot } from '../../utils/project-root.js';
import { projectOption, tagOption } from '../../utils/shared-options.js';
import {
	formatFlush,
	formatImport,
	formatPlan,
	formatProgressSwitch,
	formatPullPlan,
	formatPullResult,
	formatResult,
	formatStatus,
	formatUnlink,
	formatUpToDate,
	formatWarnings,
	hasPullChanges,
	hasTaskChanges,
	hasWrites
} from './github-format.js';

const readingFrom = (tracker: string) => `Reading issues from ${tracker}…`;

interface CommonOptions {
	project?: string;
	json?: boolean;
}

interface StatusOptions extends CommonOptions {
	repo?: string;
}

interface PushCommandOptions extends CommonOptions {
	tag?: string;
	allTags?: boolean;
	id?: string;
	dryRun?: boolean;
	yes?: boolean;
	repo?: string;
	includeDetails?: boolean;
	closeOrphans?: boolean;
	strict?: boolean;
	flushOnly?: boolean;
}

interface PullCommandOptions extends CommonOptions {
	tag?: string;
	allTags?: boolean;
	id?: string;
	dryRun?: boolean;
	yes?: boolean;
	repo?: string;
}

interface ImportCommandOptions extends CommonOptions {
	tag?: string;
	label?: string;
	dryRun?: boolean;
	repo?: string;
}

interface UnlinkOptions extends CommonOptions {
	tag?: string;
}

export class GithubCommand extends Command {
	private tmCore?: TmCore;
	private lastLabel?: string;

	constructor(name?: string) {
		super(name || 'issues');

		this.alias('github')
			.description('Sync tasks with GitHub, GitLab or Jira')
			.helpCommand('help [command]', 'Show help for a command');
		this.addStatusCommand();
		this.addPushCommand();
		this.addPullCommand();
		this.addImportCommand();
		this.addUnlinkCommand();
		this.addProgressCommand();
	}

	private addStatusCommand(): void {
		this.command('status')
			.description(
				'Show the sign-in, the repo or Jira project, and linked task counts'
			)
			.option('--repo <name>', 'Repository, or Jira project key, to check')
			.addOption(projectOption())
			.option('--json', 'Print JSON')
			.action((options: StatusOptions) =>
				this.guard(options, () => this.runStatus(options))
			);
	}

	private addPushCommand(): void {
		this.command('push')
			.description('Create or update issues for tasks')
			.addOption(tagOption())
			.option('--all-tags', 'Push every tag')
			.option('-i, --id <ids>', 'Only push these task ids, comma separated')
			.option('--dry-run', 'Show the plan without writing anything')
			.option('-y, --yes', 'Write without asking for confirmation')
			.option(
				'--repo <name>',
				'Repository, or Jira project key (default: from the git remote or config.json)'
			)
			.option(
				'--include-details',
				'Include task details in issue bodies (remembered for later pushes)'
			)
			.option(
				'--no-include-details',
				'Leave task details out of issues pushed with them'
			)
			.option('--close-orphans', 'Close open issues whose task is gone')
			.option('--strict', 'Exit 1 when the push printed a warning')
			.addOption(
				new Option(
					'--flush-only',
					'Only send the queued status changes (github.progress "github")'
				).conflicts('dryRun')
			)
			.addOption(projectOption())
			.option('--json', 'Print JSON (needs --yes or --dry-run)')
			.addHelpText(
				'after',
				`
Settings under "github" in .taskgraph/config.json change what push does:
  project      Keep a Projects board's Status and Priority in step
  milestones   Put new issues in a milestone, per tag
  issueTypes   Give new issues an issue type, per tag
  labelPrefix  Start labels with another word than taskgraph
See https://taskgraph-ai.com/capabilities/github-sync
For Jira: https://taskgraph-ai.com/capabilities/jira-sync

Examples:
  $ taskgraph issues push --dry-run      # Preview the active tag
  $ taskgraph issues push --all-tags -y  # Push every tag without asking
  $ taskgraph issues push --id 1,2       # Push only tasks 1 and 2
`
			)
			.action((options: PushCommandOptions) =>
				this.guard(options, () => this.runPush(options))
			);
	}

	private addPullCommand(): void {
		this.command('pull')
			.description(
				'Update task statuses from their issues (status only, never writes to them)'
			)
			.addOption(tagOption())
			.option('--all-tags', 'Pull every tag')
			.option('-i, --id <ids>', 'Only pull these task ids, comma separated')
			.option('--dry-run', 'Show the plan without changing any task')
			.option('-y, --yes', 'Update tasks without asking for confirmation')
			.option(
				'--repo <name>',
				'Repository, or Jira project key (default: from the git remote or config.json)'
			)
			.addOption(projectOption())
			.option('--json', 'Print JSON (needs --yes or --dry-run)')
			.addHelpText(
				'after',
				`
A task whose issue changed and the task didn't takes the issue's status.
A task that changed on both sides keeps its local status and is reported.

Examples:
  $ taskgraph issues pull --dry-run   # Preview the active tag
  $ taskgraph issues pull -y          # Update tasks without asking
`
			)
			.action((options: PullCommandOptions) =>
				this.guard(options, () => this.runPull(options))
			);
	}

	private addImportCommand(): void {
		this.command('import')
			.description(
				'Create a linked task for each open issue (reads issues, never writes to them)'
			)
			.option('--label <name>', 'Only import issues with this label')
			.addOption(tagOption())
			.option('--dry-run', 'Show what would be imported without adding tasks')
			.option('-y, --yes', "Accepted for scripts; import doesn't ask")
			.option(
				'--repo <name>',
				'Repository, or Jira project key (default: from the git remote or config.json)'
			)
			.addOption(projectOption())
			.option('--json', 'Print JSON')
			.addHelpText(
				'after',
				`
An issue already linked to a task is skipped, so running import again adds
nothing. An unlinked task titled "<title> (#<n>)" is linked to issue #<n>
instead of getting a duplicate. Push never changes an imported issue; pull
marks its task done when the issue closes.

Examples:
  $ taskgraph issues import --dry-run      # Preview
  $ taskgraph issues import --label bug    # Only issues labelled bug
`
			)
			.action((options: ImportCommandOptions) =>
				this.guard(options, () => this.runImport(options))
			);
	}

	private addUnlinkCommand(): void {
		this.command('unlink')
			.description('Forget the issue a task is linked to')
			.argument('<id>', 'Task id')
			.addOption(tagOption())
			.addOption(projectOption())
			.option('--json', 'Print JSON')
			.action((id: string, options: UnlinkOptions) =>
				this.guard(options, () => this.runUnlink(id, options))
			);
	}

	/** Run an action, report errors, exit non-zero on failure */
	private async guard(
		options: CommonOptions,
		action: () => Promise<void>
	): Promise<void> {
		let failed = false;
		try {
			await this.initializeCore(options);
			await action();
		} catch (error) {
			failed = true;
			displayError(error, { skipExit: true });
		} finally {
			await this.tmCore?.close();
		}
		if (failed) process.exit(1);
	}

	private async initializeCore(options: CommonOptions): Promise<void> {
		if (!this.tmCore) {
			const root = path.resolve(getProjectRoot(options.project));
			this.tmCore = await createTmCore({ projectPath: root });
		}
	}

	private core(): TmCore {
		if (!this.tmCore) throw new Error('TmCore not initialized');
		return this.tmCore;
	}

	private async runStatus(options: StatusOptions): Promise<void> {
		const status = await this.core().github.status({ repo: options.repo });
		console.log(options.json ? formatJson(status) : formatStatus(status));
	}

	private addProgressCommand(): void {
		this.command('progress')
			.description(
				'Keep task status and assignees on GitHub (on), or in tasks.json (off)'
			)
			.addArgument(new Argument('<state>', 'on or off').choices(['on', 'off']))
			.option(
				'--repo <name>',
				'Repository, or Jira project key (default: from the git remote or config.json)'
			)
			.addOption(projectOption())
			.option('--json', 'Print JSON')
			.addHelpText(
				'after',
				`
on: pulls once, moves status, assignees and issue links out of tasks.json
into the gitignored .taskgraph/progress.json, and sets github.progress.
off: pulls, then writes them back into tasks.json. Both print what to commit.
See https://taskgraph-ai.com/capabilities/github-progress
`
			)
			.action((state: 'on' | 'off', options: StatusOptions) =>
				this.guard(options, async () => {
					const result = await this.core().github.progress.switchTo(
						state === 'on' ? 'github' : 'file',
						{ repo: options.repo }
					);
					console.log(
						options.json ? formatJson(result) : formatProgressSwitch(result)
					);
				})
			);
	}

	private async runPush(options: PushCommandOptions): Promise<void> {
		if (options.flushOnly) {
			const result = await this.core().github.progress.flushCounted({
				tag: options.tag,
				allTags: options.allTags
			});
			console.log(options.json ? formatJson(result) : formatFlush(result));
			return;
		}
		const pushOptions: PushOptions = {
			repo: options.repo,
			tag: options.tag,
			allTags: options.allTags,
			taskIds: options.id,
			includeDetails: options.includeDetails,
			closeOrphans: options.closeOrphans
		};

		const result = await this.pushOrPreview(options, pushOptions);
		// Exit 0 by default: the issues did sync, and scripts may rely on that (#1217)
		if (options.strict && result && result.warnings.length > 0) {
			process.exitCode = 1;
		}
	}

	/** The push's result; undefined when the user said no */
	private async pushOrPreview(
		options: PushCommandOptions,
		pushOptions: PushOptions
	): Promise<PushResult | undefined> {
		const core = this.core();
		if (options.dryRun) {
			const result = await this.spin(
				options,
				readingFrom(core.github.trackerName),
				() => core.github.push({ ...pushOptions, dryRun: true })
			);
			this.print(options, result, [
				formatPlan(result.plan),
				formatResult(result)
			]);
			this.warn(options, result.warnings);
			return result;
		}

		// push runs this plan, so GitHub and the board are read once (#1218)
		const plan = await this.spin(
			options,
			readingFrom(core.github.trackerName),
			() => core.github.planPush(pushOptions)
		);
		if (!hasWrites(plan)) {
			const result = await core.github.push(
				{ ...pushOptions, dryRun: true },
				plan
			);
			// As a real push reports it: --json with --yes had `project` before (#1218)
			const project = plan.projectBoard && {
				added: 0,
				updated: 0,
				synced: plan.project !== undefined
			};
			this.print(
				options,
				{ ...result, dryRun: false, ...(project && { project }) },
				[formatPlan(plan), formatUpToDate(plan, core.github.trackerName)]
			);
			this.warn(options, result.warnings);
			return result;
		}

		if (!options.yes) {
			if (options.json || !this.isInteractive()) {
				throw new Error(
					`Refusing to write to ${core.github.trackerName} without confirmation. Pass --yes to proceed or --dry-run to preview.`
				);
			}
			console.log(formatPlan(plan));
			this.warn(options, plan.warnings ?? []);
			const yes = await confirm(
				`Write these changes to ${plan.repo}?`,
				`Cancelled; nothing was written to ${core.github.trackerName}`
			);
			if (!yes) return undefined;
		}

		const result = await this.spin(
			options,
			`Writing to ${core.github.trackerName}…`,
			() => core.github.push({ ...pushOptions, dryRun: false }, plan)
		);
		this.print(options, result, [
			...(options.yes ? [formatPlan(result.plan)] : []),
			formatResult(result)
		]);
		// Asked first: the plan's warnings were printed above the question
		this.warn(
			options,
			options.yes
				? result.warnings
				: result.warnings.filter((w) => !plan.warnings?.includes(w))
		);
		return result;
	}

	/** Runs a call to GitHub under a spinner, on stderr; --json shows none */
	private async spin<T>(
		options: CommonOptions,
		label: string,
		call: () => Promise<T>
	): Promise<T> {
		// On a pipe the spinner is a printed line, so print each label once
		const printed = !process.stderr.isTTY && this.lastLabel === label;
		if (options.json || printed) return call();
		this.lastLabel = label;
		const spinner = createSpinner(label).start();
		try {
			return await call();
		} finally {
			spinner.stop();
		}
	}

	/** Warnings on stderr, so piped stdout stays the plan and counts (#1217) */
	private warn(options: CommonOptions, warnings: string[]): void {
		if (warnings.length > 0 && !options.json) {
			console.error(formatWarnings(warnings));
		}
	}

	private async runPull(options: PullCommandOptions): Promise<void> {
		const core = this.core();
		const pullOptions: PullOptions = {
			repo: options.repo,
			tag: options.tag,
			allTags: options.allTags,
			taskIds: options.id
		};

		if (options.dryRun) {
			const result = await this.spin(
				options,
				readingFrom(core.github.trackerName),
				() => core.github.pull({ ...pullOptions, dryRun: true })
			);
			this.print(options, result, [
				formatPullPlan(result.plan, core.github.trackerName),
				formatPullResult(result)
			]);
			this.warn(options, result.plan.warnings ?? []);
			return;
		}

		const plan = await this.spin(
			options,
			readingFrom(core.github.trackerName),
			() => core.github.planPull(pullOptions)
		);
		this.warn(options, plan.warnings ?? []);
		if (!hasPullChanges(plan)) {
			const result = await this.spin(
				options,
				readingFrom(core.github.trackerName),
				() => core.github.pull({ ...pullOptions, dryRun: true })
			);
			this.print(options, { ...result, dryRun: false }, [
				formatPullPlan(plan, core.github.trackerName),
				'Task statuses are already up to date.'
			]);
			return;
		}

		// Only a status or assignee change needs asking about; marking tasks in sync is bookkeeping
		if (hasTaskChanges(plan) && !options.yes) {
			if (options.json || !this.isInteractive()) {
				throw new Error(
					'Refusing to change tasks without confirmation. Pass --yes to proceed or --dry-run to preview.'
				);
			}
			console.log(formatPullPlan(plan, core.github.trackerName));
			const yes = await confirm(
				'Update these tasks?',
				'Cancelled; no tasks were changed'
			);
			if (!yes) return;
		}

		const result = await this.spin(
			options,
			readingFrom(core.github.trackerName),
			() => core.github.pull({ ...pullOptions, dryRun: false })
		);
		this.print(options, result, [
			...(options.yes
				? [formatPullPlan(result.plan, core.github.trackerName)]
				: []),
			formatPullResult(result)
		]);
	}

	private async runImport(options: ImportCommandOptions): Promise<void> {
		const core = this.core();
		const result = await this.spin(
			options,
			readingFrom(core.github.trackerName),
			() =>
				core.github.import({
					repo: options.repo,
					tag: options.tag,
					label: options.label,
					dryRun: options.dryRun
				})
		);
		this.print(options, result, [formatImport(result)]);
	}

	private async runUnlink(id: string, options: UnlinkOptions): Promise<void> {
		const result = await this.core().github.unlink(id, { tag: options.tag });
		console.log(options.json ? formatJson(result) : formatUnlink(result));
	}

	private print(options: CommonOptions, json: unknown, text: string[]): void {
		// Task and issue titles: none can close a fence an agent reads
		console.log(
			options.json
				? formatJson(neutralizeTaskData(json as object))
				: text.join('\n\n')
		);
	}

	/** Can we prompt? Overridable for tests */
	protected isInteractive(): boolean {
		return Boolean(process.stdin.isTTY && process.stdout.isTTY);
	}
}
