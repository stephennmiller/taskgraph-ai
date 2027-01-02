/**
 * @fileoverview `taskgraph note <id> 'text'`: log progress on a task or
 * subtask as written, with no AI call. Thin layer over tm-core's
 * tasks.addNote(), which appends the note with a timestamp under the
 * tasks.json lock. `--file -` reads the note from stdin.
 */

import { createTmCore, MAX_NOTE_BYTES, type TmCore } from '@tm/core';
import { Command } from 'commander';
import { formatNoteAdded } from '../ui/formatters/task-update-formatters.js';
import { displayError, printError } from '../utils/error-handler.js';
import { getProjectRoot } from '../utils/project-root.js';
import { projectOption, tagOption } from '../utils/shared-options.js';
import { readTextSource, SourceTooLargeError } from '../utils/text-source.js';

export interface NoteCommandOptions {
	file?: string;
	tag?: string;
	project?: string;
}

const USAGE_HINT = "Write it after the ID: `taskgraph note 3 'what you did'`";

/** Some slack for the blank lines around a note that get trimmed */
export const readNoteSource = (file: string): Promise<string> =>
	readTextSource(file, MAX_NOTE_BYTES + 1024);

export class NoteCommand extends Command {
	private tmCore?: TmCore;

	constructor(name?: string) {
		super(name || 'note');

		this.description('Log a progress note on a task, as written')
			.argument('<id>', 'Task or subtask ID (3 or 3.2)')
			.argument('[text...]', 'The note; quote it to keep spacing')
			.option('--file <path>', 'Read the note from a file, or - for stdin')
			.addOption(tagOption())
			.addOption(projectOption())
			.action(
				async (id: string, words: string[], options: NoteCommandOptions) => {
					await this.executeCommand(id, words, options);
				}
			);
	}

	private async executeCommand(
		id: string,
		words: string[],
		options: NoteCommandOptions
	): Promise<void> {
		const inline = words.join(' ');
		if (inline && options.file) {
			printError(
				'Pass the note as text or with --file, not both',
				"Use one: `taskgraph note 3 'text'` or `taskgraph note 3 --file notes.md`"
			);
			process.exit(1);
		}

		let text = inline;
		if (options.file) {
			try {
				text = await readNoteSource(options.file);
			} catch (error: any) {
				if (error instanceof SourceTooLargeError) {
					printError(
						`The note is over ${MAX_NOTE_BYTES / 1024} KB`,
						'Keep the note to what you did or decided, and link to the rest'
					);
				} else {
					printError(
						`Couldn't read ${options.file}: ${error.code ?? error.message}`,
						'Check the path, or pipe the note in with `--file -`'
					);
				}
				process.exit(1);
			}
		}
		if (!text.trim()) {
			printError('The note is empty', USAGE_HINT);
			process.exit(1);
		}

		let hasError = false;
		try {
			this.tmCore = await createTmCore({
				projectPath: getProjectRoot(options.project)
			});
			const note = await this.tmCore.tasks.addNote(id, text, {
				tag: options.tag
			});
			console.log(formatNoteAdded(note));
		} catch (error: any) {
			hasError = true;
			displayError(error, { skipExit: true });
		} finally {
			this.tmCore = undefined;
		}
		if (hasError) process.exit(1);
	}

	static register(program: Command, name?: string): NoteCommand {
		const command = new NoteCommand(name);
		program.addCommand(command);
		return command;
	}
}
