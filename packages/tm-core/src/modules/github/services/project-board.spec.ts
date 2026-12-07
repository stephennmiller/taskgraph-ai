import { describe, expect, it } from 'vitest';
import { projectConfigFrom } from './project-board.js';

describe('projectConfigFrom', () => {
	it("fills in the issue's defaults", () => {
		const config = projectConfigFrom({ owner: ' acme ', number: 3 });

		expect(config).toMatchObject({
			owner: 'acme',
			number: 3,
			fieldNames: { status: 'Status', priority: 'Priority' }
		});
		if (typeof config === 'string') throw new Error(config);
		expect(Object.fromEntries(config.options.status)).toEqual({
			pending: 'Ready',
			'in-progress': 'In progress',
			review: 'In review',
			done: 'Done',
			deferred: 'Deferred',
			cancelled: 'Cancelled',
			blocked: 'Blocked'
		});
		expect(config.options.priority.get('high')).toBe('High');
	});

	it('takes field names and option names from config, keeping defaults for the rest', () => {
		const config = projectConfigFrom(
			JSON.parse(
				'{"owner":"acme","number":3,"status":{"field":"State","options":{"pending":"Todo","__proto__":"Proto","done":5}},"priority":{"options":{"critical":"P0"}}}'
			)
		);

		if (typeof config === 'string') throw new Error(config);
		expect(config.fieldNames).toEqual({
			status: 'State',
			priority: 'Priority'
		});
		expect(config.options.status.get('pending')).toBe('Todo');
		expect(config.options.status.get('__proto__')).toBe('Proto');
		expect(config.options.status.get('done')).toBe('Done');
		expect(config.options.priority.get('critical')).toBe('P0');
	});

	it.each([
		null,
		'acme/3',
		{ number: 3 },
		{ owner: ' ', number: 3 },
		{ owner: 'acme', number: '3' },
		{ owner: 'acme', number: 0 },
		{ owner: 'acme', number: 1.5 }
	])('says what is wrong with %j', (raw) => {
		expect(projectConfigFrom(raw)).toMatch(/needs an "owner"/);
	});
});
