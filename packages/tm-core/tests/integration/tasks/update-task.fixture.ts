/**
 * @fileoverview Shared fixtures for the update-task integration tests: a
 * stored task, the AI's rewrite of it, and the AI service's reply
 */

export const stored = (extra = {}) => ({
	id: '1',
	title: 'Original Task',
	description: 'Original description',
	status: 'pending',
	dependencies: [] as string[],
	priority: 'low',
	details: 'Stored details',
	testStrategy: 'Stored strategy',
	subtasks: [] as unknown[],
	...extra
});

export const fromAi = (extra = {}) => ({
	id: 1,
	title: 'Updated Task',
	description: 'Updated description',
	status: 'pending',
	dependencies: [] as Array<string | number>,
	priority: 'high',
	details: 'New details',
	testStrategy: 'New tests',
	subtasks: [] as unknown[] | null,
	...extra
});

export const sub = (id: number, extra = {}) => ({
	id,
	title: `S${id}`,
	status: 'pending',
	dependencies: [] as Array<string | number>,
	...extra
});

export const reply = (mainResult: unknown) => ({
	mainResult,
	telemetryData: { totalTokens: 7 } as any,
	tagInfo: { currentTag: 'master', availableTags: ['master'] },
	providerName: 'claude-code',
	modelId: 'sonnet'
});
