import { describe, expect, it } from 'vitest';
import { normalizeAssignee } from './assignee.js';

describe('normalizeAssignee', () => {
	it('stores a login lowercase, without a leading @', () => {
		expect(normalizeAssignee(' @OctoCat ')).toBe('octocat');
		expect(normalizeAssignee('dev_acme')).toBe('dev_acme');
		// GitLab usernames may hold dots
		expect(normalizeAssignee('jane.doe')).toBe('jane.doe');
	});

	it('reads an empty value as clearing the assignee', () => {
		expect(normalizeAssignee('')).toBeNull();
		expect(normalizeAssignee('  ')).toBeNull();
	});

	it('refuses what cannot be a login, with a hint', () => {
		for (const bad of ['a b', '-lead', '.lead', 'x/y', 'a;rm']) {
			expect(() => normalizeAssignee(bad)).toThrow(
				/isn't a GitHub or GitLab username/
			);
		}
	});

	it('takes a name or an email for a project on Jira', () => {
		expect(normalizeAssignee(' Zoë O’Neil ', true)).toBe('zoë o’neil');
		expect(normalizeAssignee('Jane@Acme.test', true)).toBe('jane@acme.test');
		expect(normalizeAssignee(' ', true)).toBeNull();
		expect(() => normalizeAssignee('a\u001b[2Jb', true)).toThrow(
			/isn't a name or email/
		);
	});
});
