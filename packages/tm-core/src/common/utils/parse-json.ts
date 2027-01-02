/**
 * @fileoverview JSON.parse for a file's text. Some Windows editors save UTF-8
 * with a byte-order mark first, which JSON.parse refuses.
 */

/** Parse a file's text as JSON, with or without a byte-order mark */
export function parseJson(text: string): any {
	return JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text);
}
