import { execFile } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GhCliClient } from './gh-cli-client.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

const execFileMock = vi.mocked(execFile) as unknown as ReturnType<typeof vi.fn>;
const stdinEnd = vi.fn();

/** Queue `gh api -i` style responses: status line, headers, blank line, body */
function respond(
	status: number,
	body: unknown,
	headers: Record<string, string> = {}
) {
	const head = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`);
	const stdout = `HTTP/2.0 ${status} X\r\n${head.join('')}\r\n${JSON.stringify(body)}`;
	execFileMock.mockImplementationOnce(
		(
			_cmd: string,
			_args: string[],
			_opts: unknown,
			cb: (e: Error | null, out: string, err: string) => void
		) => {
			cb(status >= 400 ? new Error('exit 1') : null, stdout, '');
			return { stdin: { on: vi.fn(), end: stdinEnd } };
		}
	);
}

const rawIssue = (number: number, extra: Record<string, unknown> = {}) => ({
	number,
	html_url: `https://github.com/acme/app/issues/${number}`,
	title: `t${number}`,
	body: 'b',
	labels: [{ name: 'taskgraph' }],
	state: 'open',
	state_reason: null,
	...extra
});

const callArgs = (index: number) =>
	execFileMock.mock.calls[index][1] as string[];

describe('GhCliClient', () => {
	let client: GhCliClient;
	const sleep = vi.fn(() => Promise.resolve());

	beforeEach(() => {
		execFileMock.mockReset();
		stdinEnd.mockReset();
		sleep.mockClear();
		client = new GhCliClient('acme/app', { sleep });
	});

	it('lists issues by label via execFile with an argument array, skipping pull requests', () => {
		respond(200, [
			rawIssue(1, { assignees: [{ login: 'OctoCat' }] }),
			rawIssue(2, { pull_request: {} })
		]);

		return client.listIssues('taskgraph').then((issues) => {
			expect(execFileMock.mock.calls[0][0]).toBe('gh');
			expect(callArgs(0)).toEqual([
				'api',
				'-i',
				'-X',
				'GET',
				'repos/acme/app/issues?labels=taskgraph&state=all&per_page=100&page=1'
			]);
			expect(issues).toEqual([
				{
					number: 1,
					url: 'https://github.com/acme/app/issues/1',
					title: 't1',
					body: 'b',
					labels: ['taskgraph'],
					assignees: ['octocat'],
					state: 'open',
					stateReason: undefined
				}
			]);
		});
	});

	it('sends request bodies on stdin and never in the arguments', () => {
		const title = '$(touch pwned); `rm -rf /` "quoted"';
		respond(201, rawIssue(5, { title }));

		return client
			.createIssue({ title, body: 'x', labels: ['taskgraph'] })
			.then(() => {
				const args = callArgs(0);
				expect(args).toEqual([
					'api',
					'-i',
					'-X',
					'POST',
					'repos/acme/app/issues',
					'--input',
					'-'
				]);
				expect(args.join(' ')).not.toContain('pwned');
				expect(JSON.parse(stdinEnd.mock.calls[0][0])).toEqual({
					title,
					body: 'x',
					labels: ['taskgraph']
				});
			});
	});

	it('removes one assignee through the assignees endpoint, leaving the others', () => {
		respond(200, rawIssue(5, { assignees: [{ login: 'Carol' }] }));

		return client.changeAssignees(5, 'remove', ['alice']).then((issue) => {
			expect(callArgs(0)).toEqual([
				'api',
				'-i',
				'-X',
				'DELETE',
				'repos/acme/app/issues/5/assignees',
				'--input',
				'-'
			]);
			expect(JSON.parse(stdinEnd.mock.calls[0][0])).toEqual({
				assignees: ['alice']
			});
			expect(issue.assignees).toEqual(['carol']);
		});
	});

	it('reads blocked-by for many issues in one GraphQL query, skipping bad and missing numbers', () => {
		respond(200, {
			data: {
				repository: {
					i3: { id: 'I_3', blockedBy: { nodes: [{ id: 'I_1' }] } },
					i4: null
				}
			},
			errors: [{ type: 'NOT_FOUND', message: 'no issue 4' }]
		});

		return client.getBlockedBy([3, 4, 3, -1, 1.5]).then((relations) => {
			expect(callArgs(0)).toEqual([
				'api',
				'-i',
				'-X',
				'POST',
				'graphql',
				'--input',
				'-'
			]);
			const body = JSON.parse(stdinEnd.mock.calls[0][0]);
			expect(body.variables).toEqual({ owner: 'acme', name: 'app' });
			expect(body.query).toContain(
				'i3: issue(number: 3) { id blockedBy(first: 100) { nodes { id } } }'
			);
			expect(body.query).toContain('i4: issue(number: 4)');
			expect(body.query).not.toContain('-1');
			expect(body.query).not.toContain('1.5');
			expect([...relations]).toEqual([[3, { id: 'I_3', blockedBy: ['I_1'] }]]);
		});
	});

	it('throws when GitHub has no issue dependencies', () => {
		respond(200, {
			errors: [
				{
					type: 'undefinedField',
					message: "Field 'blockedBy' doesn't exist on type 'Issue'"
				}
			]
		});

		return expect(client.getBlockedBy([3])).rejects.toThrow(
			"Field 'blockedBy' doesn't exist"
		);
	});

	it('reads the open pull requests that close each issue (#1227)', () => {
		respond(200, {
			data: {
				repository: {
					i2: {
						closedByPullRequestsReferences: {
							nodes: [
								{ number: 20, state: 'OPEN' },
								{ number: 19, state: 'MERGED' }
							]
						}
					},
					i3: { closedByPullRequestsReferences: { nodes: [] } }
				}
			}
		});

		return client.getClosingPullRequests([2, 3]).then((closing) => {
			const body = JSON.parse(stdinEnd.mock.calls[0][0]);
			expect(body.query).toContain(
				'i2: issue(number: 2) { closedByPullRequestsReferences(first: 10) { nodes { number state } } }'
			);
			expect([...closing]).toEqual([[2, [20]]]);
		});
	});

	it.each([
		['add', 'addBlockedBy', 'AddBlockedByInput'],
		['remove', 'removeBlockedBy', 'RemoveBlockedByInput']
	] as const)(
		'%ss a blocked-by relationship by node ids',
		(change, mutation, input) => {
			respond(200, { data: { [mutation]: { clientMutationId: null } } });

			return client.changeBlockedBy(change, 'I_3', 'I_1').then(() => {
				const body = JSON.parse(stdinEnd.mock.calls[0][0]);
				expect(body.query).toBe(
					`mutation($input: ${input}!) { ${mutation}(input: $input) { clientMutationId } }`
				);
				expect(body.variables).toEqual({
					input: { issueId: 'I_3', blockingIssueId: 'I_1' }
				});
			});
		}
	);

	const fieldNames = { status: 'Status', priority: 'Priority' };

	it('reads a board by owner and number, passing every value as a variable', () => {
		const status = { id: 'F_s', options: [{ id: 'O_1', name: 'Ready' }] };
		respond(200, {
			data: {
				user: null,
				organization: { projectV2: { id: 'PVT_1', status, priority: {} } }
			},
			errors: [{ type: 'NOT_FOUND', message: 'no user acme' }]
		});

		return client.getProject('acme', 3, fieldNames).then((board) => {
			const body = JSON.parse(stdinEnd.mock.calls[0][0]);
			expect(body.variables).toEqual({
				owner: 'acme',
				number: 3,
				...fieldNames
			});
			expect(body.query).toContain(
				'user(login: $owner) { projectV2(number: $number)'
			);
			expect(body.query).toContain('organization(login: $owner)');
			expect(body.query).toContain(
				'status: field(name: $status) { ... on ProjectV2SingleSelectField { id options { id name } } }'
			);
			// Priority is not a single-select field there
			expect(board).toEqual({ id: 'PVT_1', fields: { status } });
		});
	});

	it('answers null when neither a user nor an organization has the board', () => {
		respond(200, {
			data: { user: null, organization: null },
			errors: [
				{ type: 'NOT_FOUND', message: 'a' },
				{ type: 'NOT_FOUND', message: 'b' }
			]
		});

		return expect(client.getProject('acme', 3, fieldNames)).resolves.toBeNull();
	});

	it('throws when the token may not read projects', () => {
		respond(200, {
			data: { user: null, organization: null },
			errors: [{ type: 'INSUFFICIENT_SCOPES', message: 'needs read:project' }]
		});

		return expect(client.getProject('acme', 3, fieldNames)).rejects.toThrow(
			'needs read:project'
		);
	});

	it("reads each issue's item on the board, ignoring other boards", () => {
		respond(200, {
			data: {
				repository: {
					i3: {
						id: 'I_3',
						projectItems: {
							nodes: [
								{
									id: 'PVTI_x',
									project: { id: 'PVT_other' },
									status: null,
									priority: null
								},
								{
									id: 'PVTI_3',
									project: { id: 'PVT_1' },
									status: { optionId: 'O_1' },
									priority: {}
								}
							]
						}
					},
					i4: { id: 'I_4', projectItems: { nodes: [] } }
				}
			}
		});

		return client
			.getProjectItems([3, 4, 0], 'PVT_1', fieldNames)
			.then((issues) => {
				const body = JSON.parse(stdinEnd.mock.calls[0][0]);
				expect(body.variables).toEqual({
					owner: 'acme',
					name: 'app',
					...fieldNames
				});
				expect(body.query).toContain('i3: issue(number: 3) { ...item }');
				expect(body.query).not.toContain('issue(number: 0)');
				expect([...issues]).toEqual([
					[
						3,
						{
							id: 'I_3',
							item: { id: 'PVTI_3', status: 'O_1', priority: undefined }
						}
					],
					[4, { id: 'I_4' }]
				]);
			});
	});

	it('adds an issue to a board and sets a single-select field, by input variables', () => {
		respond(200, {
			data: { addProjectV2ItemById: { item: { id: 'PVTI_3' } } }
		});
		respond(200, {
			data: { updateProjectV2ItemFieldValue: { clientMutationId: null } }
		});

		return client
			.addToProject('PVT_1', 'I_3')
			.then((itemId) => {
				expect(itemId).toBe('PVTI_3');
				return client.setProjectField('PVT_1', 'PVTI_3', 'F_s', 'O_1');
			})
			.then(() => {
				const [add, set] = stdinEnd.mock.calls.map((c) => JSON.parse(c[0]));
				expect(add.query).toBe(
					'mutation($input: AddProjectV2ItemByIdInput!) { addProjectV2ItemById(input: $input) { item { id } } }'
				);
				expect(add.variables).toEqual({
					input: { projectId: 'PVT_1', contentId: 'I_3' }
				});
				expect(set.query).toBe(
					'mutation($input: UpdateProjectV2ItemFieldValueInput!) { updateProjectV2ItemFieldValue(input: $input) { clientMutationId } }'
				);
				expect(set.variables).toEqual({
					input: {
						projectId: 'PVT_1',
						itemId: 'PVTI_3',
						fieldId: 'F_s',
						value: { singleSelectOptionId: 'O_1' }
					}
				});
			});
	});

	it('reads one issue by number', () => {
		respond(200, rawIssue(5, { assignees: [{ login: 'Mona' }] }));

		return client.getIssue(5).then((issue) => {
			expect(callArgs(0).slice(2, 5)).toEqual([
				'-X',
				'GET',
				'repos/acme/app/issues/5'
			]);
			expect(issue).toMatchObject({ number: 5, assignees: ['mona'] });
		});
	});

	it('closes an issue with a state reason', () => {
		respond(200, rawIssue(5, { state: 'closed', state_reason: 'not_planned' }));

		return client
			.updateIssue(5, { state: 'closed', stateReason: 'not_planned' })
			.then((issue) => {
				expect(callArgs(0).slice(2, 5)).toEqual([
					'-X',
					'PATCH',
					'repos/acme/app/issues/5'
				]);
				expect(JSON.parse(stdinEnd.mock.calls[0][0])).toEqual({
					state: 'closed',
					state_reason: 'not_planned'
				});
				expect(issue.stateReason).toBe('not_planned');
			});
	});

	it('creates only the labels that are missing', () => {
		respond(200, [{ name: 'taskgraph' }]);
		respond(201, { name: 'taskgraph:tag/a' });

		const tagLabel = {
			name: 'taskgraph:tag/a',
			color: 'bfbfbf',
			description: 'TaskGraph tag: a'
		};
		return client
			.ensureLabels([
				{ name: 'Taskgraph', color: 'bfbfbf', description: '' },
				tagLabel,
				tagLabel
			])
			.then(() => {
				expect(execFileMock).toHaveBeenCalledTimes(2);
				expect(callArgs(1)).toContain('repos/acme/app/labels');
				expect(JSON.parse(stdinEnd.mock.calls[1][0])).toEqual(tagLabel);
			});
	});

	it('reads every page of milestones, open and closed', () => {
		const page1 = Array.from({ length: 100 }, (_, i) => ({
			number: i + 1,
			title: `m${i + 1}`,
			state: 'open'
		}));
		respond(200, page1);
		respond(200, [{ number: 101, title: 'v1', state: 'closed' }]);

		return client.listMilestones().then((milestones) => {
			expect(callArgs(0)).toEqual([
				'api',
				'-i',
				'-X',
				'GET',
				'repos/acme/app/milestones?state=all&per_page=100&page=1'
			]);
			expect(callArgs(1)[4]).toBe(
				'repos/acme/app/milestones?state=all&per_page=100&page=2'
			);
			expect(milestones).toHaveLength(101);
			expect(milestones[100]).toEqual({ number: 101, title: 'v1' });
		});
	});

	it("reads the names of the repo's issue types", () => {
		respond(200, [
			{ id: 1, name: 'Task' },
			{ id: 2, name: 'Bug' }
		]);

		return client.listIssueTypes().then((types) => {
			expect(callArgs(0)[4]).toBe('repos/acme/app/issue-types');
			expect(types).toEqual(['Task', 'Bug']);
		});
	});

	it('sends the milestone number when creating an issue', () => {
		respond(201, rawIssue(7));

		return client
			.createIssue({ title: 't', body: 'b', labels: [], milestone: 3 })
			.then(() => {
				expect(JSON.parse(stdinEnd.mock.calls[0][0]).milestone).toBe(3);
			});
	});

	it('waits for Retry-After on a rate limit, then retries', () => {
		respond(403, { message: 'secondary rate limit' }, { 'Retry-After': '3' });
		respond(201, rawIssue(6));

		return client
			.createIssue({ title: 't', body: 'b', labels: [] })
			.then((issue) => {
				expect(sleep).toHaveBeenCalledWith(3000);
				expect(execFileMock).toHaveBeenCalledTimes(2);
				expect(issue.number).toBe(6);
			});
	});

	it('throws a readable error on other failures', () => {
		respond(404, { message: 'Not Found' });

		return expect(client.listIssues('taskgraph')).rejects.toThrow(
			/404.*Not Found/
		);
	});

	it.each([404, 410])('names an issue that is gone (%i)', (status) => {
		respond(status, { message: 'This issue was deleted' });

		return expect(client.getIssue(7)).rejects.toMatchObject({
			code: 'NOT_FOUND',
			message: `Issue #7 was deleted in GitHub, or your account can't see it (${status})`
		});
	});

	it("doesn't call an issue gone when only the write was refused", () => {
		respond(404, { message: 'Not Found' });

		return expect(client.updateIssue(7, { title: 't' })).rejects.toMatchObject({
			code: 'API_ERROR',
			hint: expect.stringMatching(/can read and write issues in acme\/app$/)
		});
	});

	it.each([
		[404, 'Not Found', /^Check the name acme\/app, and that .* can open it$/],
		[
			403,
			'Resource not accessible by personal access token',
			/^Check that .* can read and write issues in acme\/app$/
		],
		[403, 'API rate limit exceeded', /^GitHub is limiting requests\. Wait/],
		[422, 'Validation Failed', undefined]
	])('says what to do about a %i %s', (status, message, hint) => {
		respond(status, { message });

		return client.listIssues('taskgraph').then(
			() => expect.unreachable(),
			(error) =>
				hint
					? expect(error.hint).toMatch(hint)
					: expect(error.hint).toBeUndefined()
		);
	});

	it('lists open issues with any label when no label is given', () => {
		respond(200, [rawIssue(1)]);

		return client.listIssues(undefined, 'open').then(() => {
			expect(callArgs(0)[4]).toBe(
				'repos/acme/app/issues?state=open&per_page=100&page=1'
			);
		});
	});

	it('reads every page of unlabelled issues, counting pull requests toward a full page', () => {
		const page1 = Array.from({ length: 100 }, (_, i) =>
			rawIssue(i + 1, i === 0 ? { pull_request: {} } : {})
		);
		respond(200, page1);
		respond(200, [rawIssue(101)]);

		return client.listIssues(undefined, 'all').then((issues) => {
			expect(callArgs(1)[4]).toBe(
				'repos/acme/app/issues?state=all&per_page=100&page=2'
			);
			expect(issues).toHaveLength(100);
			expect(execFileMock).toHaveBeenCalledTimes(2);
		});
	});

	it('reads the repo from the API', () => {
		respond(200, {
			full_name: 'acme/app',
			html_url: 'https://github.com/acme/app',
			default_branch: 'main'
		});

		return client.getRepo().then((repo) => {
			expect(repo).toEqual({
				fullName: 'acme/app',
				url: 'https://github.com/acme/app',
				defaultBranch: 'main'
			});
		});
	});

	it('reads the signed-in login with a fixed argument list', () => {
		respond(200, { login: 'octocat' });

		return client.getViewer().then((login) => {
			expect(callArgs(0)).toEqual(['api', '-i', '-X', 'GET', 'user']);
			expect(login).toBe('octocat');
		});
	});

	it('maps the issue author login', () => {
		respond(200, [rawIssue(1, { user: { login: 'octocat' } }), rawIssue(2)]);

		return client.listIssues('taskgraph').then((issues) => {
			expect(issues.map((i) => i.author)).toEqual(['octocat', undefined]);
		});
	});

	it.each([
		'../app',
		'acme/..',
		'./app',
		'acme/.',
		'.../app',
		'acme/...',
		'../..',
		'acme/....',
		'acme/repo.git',
		'acme/repo.GIT',
		'has.dot/repo',
		`acme/${'a'.repeat(101)}`
	])('rejects %s, which is not a GitHub owner/name', (repo) => {
		expect(() => new GhCliClient(repo)).toThrow(`Invalid repository "${repo}"`);
	});

	it.each([
		'acme/app',
		'a/b',
		'user-name/.github',
		'A0/my.repo_name-1',
		'org/..hidden',
		// Enterprise Managed User login
		'octocat_acme/repo',
		'legacy-/repo',
		`${'a'.repeat(39)}/${'b'.repeat(100)}`
	])('accepts GitHub repository %s', (repo) => {
		expect(() => new GhCliClient(repo)).not.toThrow();
	});
});
