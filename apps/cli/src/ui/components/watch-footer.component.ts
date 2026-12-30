/**
 * @fileoverview The line under `list --watch`
 */

import { formatTime } from '@tm/core';
import { theme } from '../theme.js';

/** `Watching tasks.json · updated 5:01 PM · Ctrl+C to stop` */
export function displayWatchFooter(updated: Date): void {
	console.log(
		theme.muted(
			`\nWatching tasks.json · updated ${formatTime(updated)} · Ctrl+C to stop`
		)
	);
}
