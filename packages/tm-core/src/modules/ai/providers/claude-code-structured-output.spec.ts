import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi
} from 'vitest';
import { z } from 'zod';
import { ClaudeCodeProvider } from './claude-code.js';

/**
 * generateObject passes the schema on, in json mode, which claude-code-model.ts
 * turns into Claude Code's --json-schema.
 */

// Mock generateObject from 'ai' SDK
const mockGenerateObject = vi.hoisted(() => vi.fn());

vi.mock('ai', () => ({
	generateObject: mockGenerateObject,
	generateText: vi.fn(),
	streamText: vi.fn(),
	streamObject: vi.fn(),
	zodSchema: vi.fn((schema) => schema),
	// Vitest throws on access to an undefined mock export
	jsonSchema: undefined,
	JSONParseError: class JSONParseError extends Error {
		constructor(
			message: string,
			public text: string
		) {
			super(message);
		}
	},
	NoObjectGeneratedError: class NoObjectGeneratedError extends Error {
		static isInstance(error: unknown) {
			return error instanceof NoObjectGeneratedError;
		}
	}
}));

// Mock jsonrepair
vi.mock('jsonrepair', () => ({
	jsonrepair: vi.fn((text) => text)
}));

vi.mock('./claude-code-model.js', () => ({
	createClaudeCodeModels: () => (modelId: string) => ({ modelId })
}));

// A `claude` on PATH for getClient to find; the mocked model never runs it
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bin-'));
fs.writeFileSync(
	path.join(bin, process.platform === 'win32' ? 'claude.exe' : 'claude'),
	'',
	{ mode: 0o755 }
);
beforeEach(() => vi.stubEnv('PATH', bin));
afterEach(() => vi.unstubAllEnvs());
afterAll(() => fs.rmSync(bin, { recursive: true, force: true }));

describe('ClaudeCodeProvider structured outputs', () => {
	let provider: any;

	beforeEach(() => {
		provider = new ClaudeCodeProvider({
			log: vi.fn(),
			getSettingsForCommand: () => ({}),
			supportedModels: ['opus', 'sonnet', 'haiku']
		});
		vi.clearAllMocks();
	});

	describe('needsExplicitJsonSchema flag', () => {
		it('should have needsExplicitJsonSchema set to true', () => {
			// This flag triggers mode: 'json' in base-provider.ts generateObject()
			expect(provider.needsExplicitJsonSchema).toBe(true);
		});

		it('should not support temperature parameter', () => {
			expect(provider.supportsTemperature).toBe(false);
		});
	});

	describe('generateObject with schema', () => {
		const testSchema = z.object({
			name: z.string(),
			age: z.number(),
			email: z.string().email()
		});

		const testMessages = [
			{ role: 'system', content: 'You are a helpful assistant.' },
			{ role: 'user', content: 'Generate a user profile' }
		];

		beforeEach(() => {
			// Mock successful generateObject response
			mockGenerateObject.mockResolvedValue({
				object: { name: 'Test User', age: 25, email: 'test@example.com' },
				usage: {
					promptTokens: 100,
					completionTokens: 50,
					totalTokens: 150
				}
			});
		});

		it('should pass schema to generateObject call', async () => {
			await provider.generateObject({
				modelId: 'sonnet',
				messages: testMessages,
				schema: testSchema,
				objectName: 'user_profile'
			});

			expect(mockGenerateObject).toHaveBeenCalledWith(
				expect.objectContaining({
					schema: testSchema
				})
			);
		});

		it('should use json mode for Claude Code', async () => {
			await provider.generateObject({
				modelId: 'sonnet',
				messages: testMessages,
				schema: testSchema,
				objectName: 'user_profile'
			});

			// mode: 'json' is set when needsExplicitJsonSchema is true
			expect(mockGenerateObject).toHaveBeenCalledWith(
				expect.objectContaining({
					mode: 'json'
				})
			);
		});

		it('should pass schemaName', async () => {
			await provider.generateObject({
				modelId: 'sonnet',
				messages: testMessages,
				schema: testSchema,
				objectName: 'user_profile'
			});

			expect(mockGenerateObject).toHaveBeenCalledWith(
				expect.objectContaining({
					schemaName: 'user_profile'
				})
			);
		});

		it('should return the structured object', async () => {
			const result = await provider.generateObject({
				modelId: 'sonnet',
				messages: testMessages,
				schema: testSchema,
				objectName: 'user_profile'
			});

			expect(result.object).toEqual({
				name: 'Test User',
				age: 25,
				email: 'test@example.com'
			});
		});

		it('should return usage information', async () => {
			const result = await provider.generateObject({
				modelId: 'sonnet',
				messages: testMessages,
				schema: testSchema,
				objectName: 'user_profile'
			});

			expect(result.usage).toEqual({
				inputTokens: 100,
				outputTokens: 50,
				totalTokens: 150,
				cachedInputTokens: 0
			});
		});
	});

	describe('complex schemas', () => {
		it('should handle nested object schemas', async () => {
			const complexSchema = z.object({
				tasks: z.array(
					z.object({
						id: z.number(),
						title: z.string(),
						subtasks: z.array(
							z.object({
								id: z.number(),
								title: z.string()
							})
						)
					})
				)
			});

			mockGenerateObject.mockResolvedValue({
				object: {
					tasks: [
						{
							id: 1,
							title: 'Main Task',
							subtasks: [{ id: 1, title: 'Subtask 1' }]
						}
					]
				},
				usage: { promptTokens: 50, completionTokens: 30, totalTokens: 80 }
			});

			const result = await provider.generateObject({
				modelId: 'sonnet',
				messages: [{ role: 'user', content: 'Generate tasks' }],
				schema: complexSchema,
				objectName: 'task_list'
			});

			expect(result.object.tasks).toHaveLength(1);
			expect(result.object.tasks[0].subtasks).toHaveLength(1);
		});

		it('should handle enum schemas (like task priority)', async () => {
			const prioritySchema = z.object({
				priority: z.enum(['high', 'medium', 'low']),
				title: z.string()
			});

			mockGenerateObject.mockResolvedValue({
				object: { priority: 'high', title: 'Important Task' },
				usage: { promptTokens: 30, completionTokens: 20, totalTokens: 50 }
			});

			const result = await provider.generateObject({
				modelId: 'sonnet',
				messages: [{ role: 'user', content: 'Create a task' }],
				schema: prioritySchema,
				objectName: 'task'
			});

			expect(result.object.priority).toBe('high');
		});
	});

	describe('error handling', () => {
		it('should throw error when schema is missing', async () => {
			await expect(
				provider.generateObject({
					modelId: 'sonnet',
					messages: [{ role: 'user', content: 'test' }],
					objectName: 'test'
					// schema is missing
				})
			).rejects.toThrow('Schema is required');
		});

		it('should throw error when objectName is missing', async () => {
			await expect(
				provider.generateObject({
					modelId: 'sonnet',
					messages: [{ role: 'user', content: 'test' }],
					schema: z.object({ name: z.string() })
					// objectName is missing
				})
			).rejects.toThrow('Object name is required');
		});

		it('should handle SDK errors gracefully', async () => {
			mockGenerateObject.mockRejectedValue(
				new Error('SDK error: Failed to generate')
			);

			await expect(
				provider.generateObject({
					modelId: 'sonnet',
					messages: [{ role: 'user', content: 'test' }],
					schema: z.object({ name: z.string() }),
					objectName: 'test'
				})
			).rejects.toThrow();
		});
	});

	describe('command schemas', () => {
		it('should work with TaskGraph command schemas', async () => {
			// This simulates the expand-task schema pattern
			const expandTaskSchema = z.object({
				subtasks: z.array(
					z.object({
						id: z.number().int().positive(),
						title: z.string().min(1),
						description: z.string().min(1),
						dependencies: z.array(z.number().int()),
						details: z.string(),
						testStrategy: z.string()
					})
				)
			});

			mockGenerateObject.mockResolvedValue({
				object: {
					subtasks: [
						{
							id: 1,
							title: 'Implement feature X',
							description: 'Description for feature X',
							dependencies: [],
							details: 'Implementation details',
							testStrategy: 'Unit tests for feature X'
						}
					]
				},
				usage: { promptTokens: 200, completionTokens: 100, totalTokens: 300 }
			});

			const result = await provider.generateObject({
				modelId: 'sonnet',
				messages: [{ role: 'user', content: 'Expand task into subtasks' }],
				schema: expandTaskSchema,
				objectName: 'subtasks'
			});

			expect(result.object.subtasks).toHaveLength(1);
			expect(result.object.subtasks[0].id).toBe(1);
			expect(result.object.subtasks[0].title).toBe('Implement feature X');
		});
	});
});
