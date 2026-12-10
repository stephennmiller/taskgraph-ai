import { describe, expect, it } from 'vitest';
import { parseReleaseHighlights } from './changelog.js';

describe('parseReleaseHighlights', () => {
	it('lists the pull request titles without their type prefix', () => {
		const notes = [
			"## What's Changed",
			'* fix: smaller CLI fixes by @someone in https://github.com/o/r/pull/12',
			'* feat(cli)!: a `go` command by @dependabot[bot] in https://github.com/o/r/pull/13',
			'* Plain title by @someone in https://github.com/o/r/pull/14',
			'',
			'**Full Changelog**: https://github.com/o/r/compare/v1.0.0...v1.0.1'
		].join('\r\n');

		expect(parseReleaseHighlights(notes)).toEqual([
			'smaller CLI fixes',
			'a `go` command',
			'Plain title'
		]);
	});

	it('returns nothing for notes without pull requests', () => {
		expect(parseReleaseHighlights('')).toEqual([]);
		expect(
			parseReleaseHighlights('**Full Changelog**: https://x/compare/a...b')
		).toEqual([]);
	});
});
