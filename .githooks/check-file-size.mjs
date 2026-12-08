/**
 * This repo's pre-commit file-size check: the generic one that
 * `taskgraph init --file-size-hook` installs (assets/githooks/), plus the
 * exceptions that only exist here.
 */
import { pathToFileURL } from 'node:url';
import {
	IGNORED_PATTERNS,
	LEGACY_OVERSIZED,
	main
} from '../assets/githooks/check-file-size.mjs';

export * from '../assets/githooks/check-file-size.mjs';

// written by `npm run evals -- --update-baseline`
IGNORED_PATTERNS.push(/^evals\/baseline\.json$/);

for (const path of [
	// Over the limit when the Jest -> Vitest migration (#71) had to touch it
	'.claude/rules/mcp.md',
	// Over the limit on main; a one-line default or parameter change must be
	// committable until it is split.
	'packages/tm-core/src/modules/ai/prompts/README.md',
	// Manual prompt test harness (~15,000 tokens on main); a stale parameter
	// removal must be committable until it is split.
	'tests/manual/prompts/prompt-test.js'
]) {
	LEGACY_OVERSIZED.add(path);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
