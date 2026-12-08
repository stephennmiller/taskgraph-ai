/**
 * @fileoverview `github progress on|off` and `github push --flush-only`
 * (#1228); tm-core is mocked
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/project-root.js', () => ({
	getProjectRoot: vi.fn((path?: string) => path || '/test/project')
}));

import { GithubCommand } from './github.command.js';

describe('GithubCommand progress', () => {
	let logSpy: any;
	let progress: Record<string, ReturnType<typeof vi.fn>>;
	let github: Record<string, unknown>;
	let command: GithubCommand;

	const output = () =>
		logSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');

	beforeEach(() => {
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		progress = {
			switchTo: vi.fn().mockResolvedValue({
				mode: 'github',
				changed: ['.taskgraph/config.json']
			}),
			flushCounted: vi.fn().mockResolvedValue({ sent: 1, queued: 0 })
		};
		github = { progress, planPush: vi.fn(), push: vi.fn() };
		command = new GithubCommand();
		(command as any).tmCore = { github, close: vi.fn() };
	});

	afterEach(() => {
		vi.clearAllMocks();
		logSpy.mockRestore();
	});

	it('turns progress on GitHub on and prints what to commit', async () => {
		await command.parseAsync(['progress', 'on'], { from: 'user' });

		expect(progress.switchTo).toHaveBeenCalledWith('github', {
			repo: undefined
		});
		expect(output()).toContain('git add .taskgraph/config.json');
	});

	it('turns it off', async () => {
		await command.parseAsync(['progress', 'off', '--json'], { from: 'user' });

		expect(progress.switchTo).toHaveBeenCalledWith('file', { repo: undefined });
	});

	it('push --flush-only sends only the queued changes', async () => {
		await (command as any).runPush({ flushOnly: true, tag: 'master' });

		expect(progress.flushCounted).toHaveBeenCalledWith({
			tag: 'master',
			allTags: undefined
		});
		expect(github.planPush).not.toHaveBeenCalled();
		expect(github.push).not.toHaveBeenCalled();
		expect(output()).toContain('Sent 1 queued change');
	});

	it('refuses push --flush-only with --dry-run, which would still send', async () => {
		command.commands
			.find((c) => c.name() === 'push')
			?.exitOverride()
			.configureOutput({ writeErr: () => {} });

		await expect(
			command.parseAsync(['push', '--flush-only', '--dry-run'], {
				from: 'user'
			})
		).rejects.toThrow(/cannot be used with/);

		expect(progress.flushCounted).not.toHaveBeenCalled();
	});
});
