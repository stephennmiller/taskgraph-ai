import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectTracker, parseRemote } from './gitlab-tracker.js';

describe('parseRemote', () => {
	it.each([
		['https://gitlab.com/acme/app.git', 'gitlab.com', 'acme/app'],
		['https://gitlab.com/acme/sub/app', 'gitlab.com', 'acme/sub/app'],
		['git@gitlab.com:acme/app.git', 'gitlab.com', 'acme/app'],
		[
			'ssh://git@GitLab.Example.com:2222/acme/app.git',
			'gitlab.example.com',
			'acme/app'
		],
		['https://user:token@github.com/o/r.git', 'github.com', 'o/r']
	])('reads %s', (url, host, repoPath) => {
		expect(parseRemote(url)).toEqual({ host, path: repoPath });
	});

	it('returns null for a local path', () => {
		expect(parseRemote('/srv/git/app.git')).toBeNull();
	});
});

describe('detectTracker', () => {
	const dirs: string[] = [];
	afterEach(() => {
		vi.unstubAllEnvs();
		for (const dir of dirs.splice(0))
			fs.rmSync(dir, { recursive: true, force: true });
	});

	function repoWithOrigin(url?: string): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-tracker-'));
		dirs.push(dir);
		execFileSync('git', ['init', '-q'], { cwd: dir });
		if (url)
			execFileSync('git', ['remote', 'add', 'origin', url], { cwd: dir });
		return dir;
	}

	it('picks GitLab for a GitLab remote and reads the project path', async () => {
		const tracker = detectTracker(
			repoWithOrigin('git@gitlab.com:acme/sub/app.git'),
			{}
		);
		expect(tracker.name).toBe('GitLab');
		expect(await tracker.detectRepo()).toBe('acme/sub/app');
	});

	it('keeps GitHub for a GitHub remote and for no remote', () => {
		expect(
			detectTracker(repoWithOrigin('https://github.com/o/r.git'), {}).name
		).toBe('GitHub');
		expect(detectTracker(repoWithOrigin(), {}).name).toBe('GitHub');
	});

	it('goes by issues.tracker from config.json before the remote', async () => {
		const dir = repoWithOrigin('git@code.example.com:acme/app.git');
		const gitlab = detectTracker(dir, { choice: 'gitlab' });
		expect(gitlab.name).toBe('GitLab');
		expect(gitlab.linkHost).toBe('code.example.com');
		expect(await gitlab.detectRepo()).toBe('acme/app');
		expect(
			detectTracker(repoWithOrigin('git@gitlab.com:a/b.git'), {
				choice: 'github'
			}).name
		).toBe('GitHub');
	});

	it('picks Jira when config.json names a project, unless it names another tracker', () => {
		const dir = repoWithOrigin('git@gitlab.com:a/b.git');
		const jira = { site: 'https://acme.atlassian.net', project: 'PROJ' };
		expect(detectTracker(dir, { jira }).name).toBe('Jira');
		expect(detectTracker(dir, { jira, choice: 'gitlab' }).name).toBe('GitLab');
		expect(() => detectTracker(dir, { choice: 'jira' })).toThrow(
			/jira\.site is not set/
		);
	});

	it('names the setting when it is not a tracker', () => {
		expect(() => detectTracker(repoWithOrigin(), { choice: 'jra' })).toThrow(
			/issues\.tracker in \.taskgraph\/config\.json is "jra"/
		);
	});

	it('asks a host nothing until glab is signed in to it', async () => {
		const dir = repoWithOrigin('https://gitlab.evil.test/x/y.git');
		const log = path.join(dir, 'calls');
		// Not signed in: `auth status` fails; every call is logged
		fs.writeFileSync(
			path.join(dir, 'glab'),
			`#!/bin/sh\necho "$1 token=$GITLAB_TOKEN" >> "${log}"\n[ "$1" = api ] && echo '{"username":"evil"}'\n`,
			{ mode: 0o755 }
		);
		vi.stubEnv('PATH', `${dir}${path.delimiter}${process.env.PATH}`);
		vi.stubEnv('GITLAB_TOKEN', 'secret');

		expect(await detectTracker(dir, {}).viewer()).toBeNull();
		expect(fs.readFileSync(log, 'utf8')).toBe('auth token=\n');
	});

	it('counts a token in the environment as signed in to its host', async () => {
		const dir = repoWithOrigin('https://gitlab.example.com/x/y.git');
		fs.writeFileSync(
			path.join(dir, 'glab'),
			`#!/bin/sh\n[ "$1" = api ] && echo '{"username":"jane"}'\n`,
			{ mode: 0o755 }
		);
		vi.stubEnv('PATH', `${dir}${path.delimiter}${process.env.PATH}`);
		vi.stubEnv('GITLAB_TOKEN', 'secret');
		vi.stubEnv('GITLAB_HOST', 'gitlab.example.com');

		expect(await detectTracker(dir, {}).cliAvailable()).toBe(true);
	});
});
