/**
 * The value of a command-line flag, given as `--name value` or `--name=value`.
 * The Agent SDK has used both forms to start Claude Code.
 *
 * @param {string[]} args
 * @param {string} name - with its dashes, e.g. `--max-turns`
 * @returns {string | undefined}
 */
export function flagValue(args, name) {
	const at = args.findIndex(
		(arg) => arg === name || arg.startsWith(`${name}=`)
	);
	if (at < 0) return undefined;
	return args[at] === name ? args[at + 1] : args[at].slice(name.length + 1);
}
