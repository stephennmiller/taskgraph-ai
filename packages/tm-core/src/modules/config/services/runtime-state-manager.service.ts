/**
 * @fileoverview Runtime State Manager Service
 * Manages runtime state separate from configuration
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { describePermissionError } from '../../../common/errors/file-errors.js';
import {
	ERROR_CODES,
	TaskGraphError
} from '../../../common/errors/taskgraph-error.js';
import { DEFAULT_CONFIG_VALUES } from '../../../common/interfaces/configuration.interface.js';
import { getLogger } from '../../../common/logger/index.js';
import { FileOperations } from '../../storage/adapters/file-storage/file-operations.js';
import { storedTagOrDefault } from '../../tasks/utils/tag-names.js';
import { type EnvMap, readProjectEnv } from './project-env.js';

/**
 * Runtime state data structure
 */
export interface RuntimeState {
	/** Currently active tag */
	currentTag: string;
	/** Last updated timestamp */
	lastUpdated?: string;
	/** Additional metadata */
	metadata?: Record<string, unknown>;
}

/** A permission error, raw from Node or already worded by the file writer */
function describeDenied(error: unknown) {
	const { hint, code, message } = error as TaskGraphError & { hint?: string };
	return code === ERROR_CODES.FILE_WRITE_ERROR && hint
		? { message, hint }
		: describePermissionError(error);
}

/**
 * The error for a state.json that can't be read or saved. It names the file
 * and the way out: a corrupt state.json is never overwritten.
 */
export function stateFileError(
	verb: 'read' | 'save',
	statePath: string,
	error: unknown
): TaskGraphError {
	const denied = describeDenied(error);
	// The path goes in the message itself: MCP replies show only the message
	return Object.assign(
		new TaskGraphError(
			denied?.message ??
				`Couldn't ${verb} ${statePath}: ${(error as Error).message}`,
			ERROR_CODES.CONFIG_ERROR,
			{ statePath },
			error as Error
		),
		{
			hint:
				denied?.hint ??
				'Fix the file, or delete it: it holds only the current tag and branch-tag mappings'
		}
	);
}

/**
 * RuntimeStateManager handles runtime state persistence
 * Single responsibility: Runtime state management (separate from config)
 */
export class RuntimeStateManager {
	private stateFilePath: string;
	private currentState: RuntimeState;
	private readonly logger = getLogger('RuntimeStateManager');

	constructor(
		projectRoot: string,
		private readonly env: EnvMap = process.env
	) {
		this.stateFilePath = path.join(projectRoot, '.taskgraph', 'state.json');
		this.currentState = {
			currentTag: DEFAULT_CONFIG_VALUES.TAGS.DEFAULT_TAG
		};
	}

	/**
	 * Load runtime state from disk
	 * @throws {TaskGraphError} when state.json exists but can't be read, so a
	 * broken file doesn't silently switch the current tag to master
	 */
	async loadState(): Promise<RuntimeState> {
		try {
			const stateData = await fs.readFile(this.stateFilePath, 'utf-8');
			const rawState = JSON.parse(stateData);
			// [] or null would otherwise mean master, and no tag change could be saved
			if (
				typeof rawState !== 'object' ||
				rawState === null ||
				Array.isArray(rawState)
			) {
				throw new Error('state.json does not hold a JSON object');
			}

			// Map legacy field names to current interface. TASKGRAPH_TAG overrides
			// the file; it can come from the project's .env, so it's checked too.
			const state: RuntimeState = {
				currentTag: storedTagOrDefault(
					this.env.TASKGRAPH_TAG || rawState.currentTag || rawState.activeTag
				),
				lastUpdated: rawState.lastUpdated,
				metadata: rawState.metadata
			};

			this.currentState = state;
			return state;
		} catch (error: any) {
			if (error.code === 'ENOENT') {
				// State file doesn't exist, use defaults
				this.logger.debug('No state.json found, using default state');

				// Check environment variable
				if (this.env.TASKGRAPH_TAG) {
					this.currentState.currentTag = storedTagOrDefault(
						this.env.TASKGRAPH_TAG
					);
				}

				return this.currentState;
			}

			throw stateFileError('read', this.stateFilePath, error);
		}
	}

	/**
	 * Save runtime state to disk
	 */
	async saveState(): Promise<void> {
		try {
			// Under the file lock, keeping keys this class doesn't manage
			// (branchTagMapping, lastSwitched, ...) as another writer left them
			await new FileOperations().modifyJson(
				this.stateFilePath,
				(existing: Record<string, unknown>) => ({
					...existing,
					...this.currentState,
					lastUpdated: new Date().toISOString()
				})
			);
		} catch (error) {
			throw stateFileError('save', this.stateFilePath, error);
		}
	}

	/**
	 * Get the currently active tag
	 */
	getCurrentTag(): string {
		return this.currentState.currentTag;
	}

	/**
	 * Set the current tag
	 */
	async setCurrentTag(tag: string): Promise<void> {
		this.currentState.currentTag = tag;
		await this.saveState();
	}

	/**
	 * Clear state file
	 */
	async clearState(): Promise<void> {
		try {
			await fs.unlink(this.stateFilePath);
		} catch (error: any) {
			if (error.code !== 'ENOENT') {
				throw error;
			}
		}
		this.currentState = {
			currentTag: DEFAULT_CONFIG_VALUES.TAGS.DEFAULT_TAG
		};
	}
}

/**
 * The current tag as every command resolves it: TASKGRAPH_TAG (from the shell
 * or the project's .env), else state.json, else master
 * @returns Null when state.json can't be read
 */
export async function readCurrentTag(
	projectRoot: string
): Promise<string | null> {
	try {
		const manager = new RuntimeStateManager(
			projectRoot,
			readProjectEnv(projectRoot)
		);
		return (await manager.loadState()).currentTag;
	} catch {
		return null;
	}
}
