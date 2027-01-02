/**
 * @fileoverview ComplexityReportManager - Handles loading and managing complexity analysis reports
 * Follows the same pattern as ConfigManager
 */

import fs from 'node:fs/promises';
import path from 'path';
import { getLogger } from '../../../common/logger/index.js';
import { parseJson } from '../../../common/utils/parse-json.js';
import { assertTagName } from '../../tasks/utils/tag-names.js';
import type {
	ComplexityAnalysis,
	ComplexityReport,
	TaskComplexityData
} from '../types.js';

const logger = getLogger('ComplexityReportManager');

/** A tag's report: task-complexity-report.json for master, _<tag> before .json otherwise */
export function complexityReportPath(
	projectRoot: string,
	tag?: string
): string {
	if (tag) assertTagName(tag);
	const tagSuffix = tag && tag !== 'master' ? `_${tag}` : '';
	return path.join(
		projectRoot,
		'.taskgraph',
		'reports',
		`task-complexity-report${tagSuffix}.json`
	);
}

/**
 * Manages complexity analysis reports
 * Handles loading, caching, and providing complexity data for tasks
 */
/** The entries the AI scored: a `placeholder` is a default for a task it left out */
export function withoutPlaceholders<T extends { placeholder?: boolean }>(
	entries: readonly T[]
): T[] {
	return entries.filter((entry) => !entry?.placeholder);
}

export class ComplexityReportManager {
	private projectRoot: string;
	// By tag, with the file's mtime, size and inode: another process (a loop's
	// Claude re-scoring tasks) can rewrite the report while this one runs
	private reportCache = new Map<
		string,
		{ report: ComplexityReport; stamp: string }
	>();

	constructor(projectRoot: string) {
		this.projectRoot = projectRoot;
	}

	/**
	 * Get the path to the complexity report file for a given tag
	 */
	private getReportPath(tag?: string): string {
		return complexityReportPath(this.projectRoot, tag);
	}

	/**
	 * Load complexity report for a given tag
	 * Cached until the file changes on disk
	 */
	async loadReport(tag?: string): Promise<ComplexityReport | null> {
		const resolvedTag = tag || 'master';
		const cacheKey = resolvedTag;

		try {
			// Inside the try: a tag that can't name a file (a hand edit) has no report
			const reportPath = this.getReportPath(tag);
			const stat = await fs.stat(reportPath);
			const stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
			const cached = this.reportCache.get(cacheKey);
			if (cached?.stamp === stamp) return cached.report;

			// Read and parse the report
			const content = await fs.readFile(reportPath, 'utf-8');
			const report = parseJson(content) as ComplexityReport;

			// Validate basic structure
			if (!report.meta || !Array.isArray(report.complexityAnalysis)) {
				logger.warn(
					`Invalid complexity report structure at ${reportPath}, ignoring`
				);
				return null;
			}

			report.complexityAnalysis = withoutPlaceholders(
				report.complexityAnalysis
			);

			this.reportCache.set(cacheKey, { report, stamp });

			logger.debug(
				`Loaded complexity report for tag '${resolvedTag}' with ${report.complexityAnalysis.length} analyses`
			);

			return report;
		} catch (error: any) {
			if (error.code === 'ENOENT') {
				// File doesn't exist - this is normal, not all projects have complexity reports
				logger.debug(`No complexity report found for tag '${resolvedTag}'`);
				return null;
			}

			// Other errors (parsing, permissions, etc.)
			logger.warn(
				`Failed to load complexity report for tag '${resolvedTag}': ${error.message}`
			);
			return null;
		}
	}

	/**
	 * Get complexity data for a specific task ID
	 */
	async getComplexityForTask(
		taskId: string | number,
		tag?: string
	): Promise<TaskComplexityData | null> {
		const report = await this.loadReport(tag);
		if (!report) {
			return null;
		}

		// Find the analysis for this task
		const analysis = report.complexityAnalysis.find(
			(a) => String(a.taskId) === String(taskId)
		);

		if (!analysis) {
			return null;
		}

		// Convert to TaskComplexityData format
		return {
			complexityScore: analysis.complexityScore,
			recommendedSubtasks: analysis.recommendedSubtasks,
			expansionPrompt: analysis.expansionPrompt,
			complexityReasoning: analysis.complexityReasoning
		};
	}

	/**
	 * Get complexity data for multiple tasks at once
	 * More efficient than calling getComplexityForTask multiple times
	 */
	async getComplexityForTasks(
		taskIds: (string | number)[],
		tag?: string
	): Promise<Map<string, TaskComplexityData>> {
		const result = new Map<string, TaskComplexityData>();
		const report = await this.loadReport(tag);

		if (!report) {
			return result;
		}

		// Create a map for fast lookups
		const analysisMap = new Map<string, ComplexityAnalysis>();
		report.complexityAnalysis.forEach((analysis) => {
			analysisMap.set(String(analysis.taskId), analysis);
		});

		// Map each task ID to its complexity data
		taskIds.forEach((taskId) => {
			const analysis = analysisMap.get(String(taskId));
			if (analysis) {
				result.set(String(taskId), {
					complexityScore: analysis.complexityScore,
					recommendedSubtasks: analysis.recommendedSubtasks,
					expansionPrompt: analysis.expansionPrompt,
					complexityReasoning: analysis.complexityReasoning
				});
			}
		});

		return result;
	}

	/**
	 * Clear the report cache
	 * @param tag - Specific tag to clear, or undefined to clear all cached reports
	 * Useful when reports are regenerated or modified externally
	 */
	clearCache(tag?: string): void {
		if (tag) {
			this.reportCache.delete(tag);
		} else {
			// Clear all cached reports
			this.reportCache.clear();
		}
	}

	/**
	 * Check if a complexity report exists for a tag
	 */
	async hasReport(tag?: string): Promise<boolean> {
		try {
			await fs.access(this.getReportPath(tag));
			return true;
		} catch {
			return false;
		}
	}
}
