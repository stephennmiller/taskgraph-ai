import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	EMAIL,
	FakeJira,
	TOKEN
} from '../../../tests/integration/github/fake-jira.js';
import { checkJira } from './doctor-jira.js';

const JIRA = { site: 'https://acme.atlassian.net', project: 'PROJ' };

describe('checkJira', () => {
	let root: string;
	const env = { JIRA_EMAIL: EMAIL, JIRA_API_TOKEN: TOKEN };
	const check = (config: object | string, vars: NodeJS.ProcessEnv = env) => {
		fs.writeFileSync(
			path.join(root, '.taskgraph', 'config.json'),
			typeof config === 'string' ? config : JSON.stringify(config)
		);
		return checkJira(root, { env: vars, fetch: new FakeJira().fetch });
	};

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-jira-'));
		fs.mkdirSync(path.join(root, '.taskgraph'));
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it('says nothing in a project that does not use Jira', async () => {
		expect(await check({})).toEqual([]);
		expect(await check({ jira: JIRA, issues: { tracker: 'github' } })).toEqual(
			[]
		);
	});

	it('passes with the project it opened', async () => {
		expect(await check({ jira: JIRA })).toEqual([
			{ name: 'jira', status: 'pass', detail: 'PROJ on acme.atlassian.net' }
		]);
	});

	it.each([
		['signed-out', JIRA, {}, 'JIRA_EMAIL and JIRA_API_TOKEN not set'],
		['signed-out', JIRA, { ...env, JIRA_API_TOKEN: 'old' }, 'did not accept'],
		['unreachable', { ...JIRA, project: 'NOPE' }, env, '(404)'],
		['invalid', { project: 'PROJ' }, env, 'jira.site is not set']
	])('fails as %s, with why and a fix', async (problem, jira, vars, why) => {
		expect(await check({ jira }, vars)).toEqual([
			{
				name: 'jira',
				status: 'fail',
				problem,
				reason: {
					message: expect.stringContaining(why),
					fix: expect.any(String)
				}
			}
		]);
	});

	it('fails on a label prefix Jira would refuse, as push does', async () => {
		const [found] = await check({
			jira: JIRA,
			github: { labelPrefix: 'my tg' }
		});
		expect(found).toMatchObject({
			status: 'fail',
			problem: 'invalid',
			reason: { message: expect.stringContaining("can't hold spaces") }
		});
	});
});
