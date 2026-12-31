import { describe, expect, it } from 'vitest';
import { readJiraConfig } from './jira-config.js';
import { JiraTracker } from './jira-tracker.js';

const site = 'https://acme.atlassian.net';

describe('jira config', () => {
	it('reads the site with or without https:// and a path', () => {
		for (const given of [site, 'acme.atlassian.net', `${site}/jira/for-you`]) {
			expect(readJiraConfig({ site: given, project: 'PROJ' })).toEqual({
				host: 'acme.atlassian.net',
				project: 'PROJ',
				statuses: new Map(),
				priorities: new Map(),
				fields: {}
			});
		}
	});

	// The token goes to this host, and a cloned project picks it
	it.each([
		undefined,
		'',
		42,
		'http://acme.atlassian.net',
		'https://evil.test',
		'https://acme.atlassian.net.evil.test',
		'https://evil.test/acme.atlassian.net',
		'https://evil.test#.atlassian.net',
		'https://acme.atlassian.net@evil.test',
		'https://user:pw@acme.atlassian.net',
		'https://acme.atlassian.net:8443',
		'https://evilatlassian.net'
	])('refuses %j as a site', (value) => {
		expect(() => readJiraConfig({ site: value, project: 'PROJ' })).toThrow(
			/jira\.site is/
		);
	});

	it.each([undefined, 'proj', 'PROJ-1', '../myself', 7])(
		'refuses %j as a project key',
		(project) => {
			expect(() => readJiraConfig({ site, project })).toThrow(
				/jira\.project is/
			);
		}
	);

	it('refuses statuses that are not a task status and a name', () => {
		const read = (statuses: unknown) => () =>
			readJiraConfig({ site, project: 'PROJ', statuses });
		expect(read({ reviewing: 'In Review' })).toThrow(/not a task status/);
		expect(read({ review: '' })).toThrow(/jira\.statuses\.review/);
		expect(read(['In Review'])).toThrow(/not an object/);
	});

	it('refuses priorities and fixed fields it cannot send', () => {
		const read = (config: object) => () =>
			readJiraConfig({ site, project: 'PROJ', ...config });
		expect(read({ priorities: { urgent: 'P0' } })).toThrow(
			/not a task priority/
		);
		expect(read({ fields: ['Team'] })).toThrow(/jira\.fields is not an object/);
		expect(read({ fields: { labels: ['x'] } })).toThrow(
			/"labels", which push writes itself/
		);
	});

	it('refuses a label prefix Jira cannot hold', () => {
		expect(
			() => new JiraTracker({ site, project: 'PROJ' }, 'task graph')
		).toThrow(/can't hold spaces/);
	});
});
