/**
 * @fileoverview Push and import without a usable `gh` or `glab` say so, and
 * how to sign in, instead of "No GitHub repository found" or a raw API path.
 * Stub CLIs on PATH stand in for signed-out ones.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubDomain } from '../../../src/modules/github/github-domain.js';
import { FileStorage } from '../../../src/modules/storage/adapters/file-storage/file-storage.js';
import { createTmCore } from '../../../src/tm-core.js';
import { seedTasks } from '../seed-tasks.js';
import { makeTask } from './fake-github.js';

const SIGNED_OUT =
	'#!/bin/sh\necho "please run: $(basename "$0") auth login" >&2\nexit 4\n';
const UNAUTHORIZED =
	'#!/bin/sh\nprintf \'HTTP/2.0 401 Unauthorized\\r\\n\\r\\n{"message":"401 Unauthorized"}\'\nexit 1\n';

describe.skipIf(process.platform === 'win32')('without a signed-in CLI', () => {
	let projectDir: string;
	let bin: string;

	const domain = async (origin: string) => {
		execFileSync('git', ['init', '-q'], { cwd: projectDir });
		execFileSync('git', ['remote', 'add', 'origin', origin], {
			cwd: projectDir
		});
		// git by its folder only; no gh or glab but the stubs
		const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
		fs.symlinkSync(git, path.join(bin, 'git'));
		for (const tool of ['sh', 'basename']) {
			fs.symlinkSync(
				execFileSync('which', [tool], { encoding: 'utf8' }).trim(),
				path.join(bin, tool)
			);
		}
		vi.stubEnv('PATH', bin);
		for (const name of [
			'GH_TOKEN',
			'GITHUB_TOKEN',
			'GH_ENTERPRISE_TOKEN',
			'GITHUB_ENTERPRISE_TOKEN',
			'GITLAB_TOKEN',
			'GITLAB_ACCESS_TOKEN',
			'OAUTH_TOKEN'
		]) {
			vi.stubEnv(name, '');
		}
		const github = new GitHubDomain(projectDir);
		const core = await createTmCore({ projectPath: projectDir });
		github.setTasksDomain(core.tasks);
		return github;
	};
	const stub = (name: string, script: string) =>
		fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });

	beforeEach(async () => {
		projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-cli-sign-in-'));
		bin = path.join(projectDir, 'bin');
		fs.mkdirSync(bin);
		fs.mkdirSync(path.join(projectDir, '.taskgraph', 'tasks'), {
			recursive: true
		});
		fs.writeFileSync(path.join(projectDir, '.taskgraph', 'config.json'), '{}');
		await seedTasks(new FileStorage(projectDir), [makeTask('1')], 'master');
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		fs.rmSync(projectDir, { recursive: true, force: true });
	});

	const GITHUB = 'https://github.com/acme/app.git';
	const GITLAB = 'https://gitlab.com/acme/app.git';
	const SELF_HOSTED = 'https://gitlab.acme.dev/acme/app.git';

	it.each([
		[
			'gh is missing',
			GITHUB,
			'',
			"gh isn't installed",
			'Install the GitHub CLI, then run `gh auth login`'
		],
		[
			'gh is signed out',
			GITHUB,
			SIGNED_OUT,
			"gh couldn't sign in to GitHub",
			'Run `gh auth login`, then try again'
		],
		[
			'glab is missing',
			GITLAB,
			'',
			"glab isn't installed",
			'Install the GitLab CLI, then run `glab auth login`'
		],
		[
			'glab is signed out of a self-managed GitLab',
			SELF_HOSTED,
			SIGNED_OUT,
			"glab couldn't sign in to gitlab.acme.dev",
			'Run `glab auth login --hostname gitlab.acme.dev`, then try again'
		],
		[
			'GitLab refuses the token',
			GITLAB,
			UNAUTHORIZED,
			"glab couldn't sign in to gitlab.com",
			'Run `glab auth login`, then try again'
		]
	])('says so when %s', async (_name, origin, script, message, hint) => {
		const github = await domain(origin);
		if (script) stub(origin === GITHUB ? 'gh' : 'glab', script);

		await expect(github.planPush()).rejects.toMatchObject({ message, hint });
		await expect(github.import({ dryRun: true })).rejects.toMatchObject({
			message,
			hint
		});
	});

	it.each([
		[GITHUB, 'gh', 'GH_TOKEN'],
		[GITHUB, 'gh', 'GH_ENTERPRISE_TOKEN'],
		[GITLAB, 'glab', 'GITLAB_TOKEN']
	])(
		'points at a refused token in the environment (%s)',
		async (origin, cli, name) => {
			const github = await domain(origin);
			stub(cli, UNAUTHORIZED);
			vi.stubEnv(name, 'expired');

			await expect(github.planPush()).rejects.toMatchObject({
				hint: `Check that the token in ${name} still works, or unset it and run \`${cli} auth login\``
			});
		}
	);

	it('keeps a host a shell would run out of the command', async () => {
		const github = await domain('https://gitlab.$(id).dev/acme/app.git');

		await expect(github.planPush()).rejects.toMatchObject({
			hint: 'Install the GitLab CLI, then run `glab auth login`'
		});
	});

	it('names a self-managed host in status too', async () => {
		const github = await domain(SELF_HOSTED);

		expect((await github.status()).signInHint).toBe(
			'Install the GitLab CLI, then run `glab auth login --hostname gitlab.acme.dev`'
		);
	});

	it('tells a missing CLI from a signed-out one in status', async () => {
		const github = await domain(GITHUB);

		expect(await github.status()).toMatchObject({
			cliInstalled: false,
			signInHint: 'Install the GitHub CLI, then run `gh auth login`'
		});
		stub('gh', SIGNED_OUT);
		expect(await github.status()).toMatchObject({
			cliInstalled: true,
			ghAvailable: false,
			signInHint: 'Run `gh auth login`, then try again'
		});
	});
});
