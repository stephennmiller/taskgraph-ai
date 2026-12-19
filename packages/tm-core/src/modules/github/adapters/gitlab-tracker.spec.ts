import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
			repoWithOrigin('git@gitlab.com:acme/sub/app.git')
		);
		expect(tracker.name).toBe('GitLab');
		expect(await tracker.detectRepo()).toBe('acme/sub/app');
	});

	it('keeps GitHub for a GitHub remote and for no remote', () => {
		expect(
			detectTracker(repoWithOrigin('https://github.com/o/r.git')).name
		).toBe('GitHub');
		expect(detectTracker(repoWithOrigin()).name).toBe('GitHub');
	});
});
