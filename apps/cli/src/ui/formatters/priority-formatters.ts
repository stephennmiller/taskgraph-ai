/**
 * @fileoverview Priority formatting utilities
 * Provides colored priority displays for tasks
 */

import type { TaskPriority } from '@tm/core';
import chalk from 'chalk';
import { theme } from '../theme.js';

/**
 * Module-level priority color map to avoid recreating on every call. Only high
 * and critical stand out.
 */
const PRIORITY_COLORS: Record<TaskPriority, (text: string) => string> = {
	critical: chalk.red.bold,
	high: chalk.red,
	medium: theme.muted,
	low: theme.muted
};

/**
 * Get colored priority display
 */
export function getPriorityWithColor(priority: TaskPriority): string {
	const colorFn = PRIORITY_COLORS[priority] || theme.text;
	return colorFn(priority);
}
