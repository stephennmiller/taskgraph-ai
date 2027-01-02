import { describe, expect, it } from 'vitest';
import { fit, plural } from './text-formatters.js';

describe('fit', () => {
	it('drops escape sequences and control characters', () => {
		const text = fit('Fix\x1b[2J\x1b]0;owned\x07 the\rlogin\x00 API', 40);

		expect(text).toBe('Fix the login API');
	});

	it('cuts a long text to the width', () => {
		expect(fit('Set up the database', 10)).toBe('Set up th…');
	});
});

describe('plural', () => {
	it('adds the s only when there is more or less than one', () => {
		expect(plural(1, 'task')).toBe('1 task');
		expect(plural(0, 'task')).toBe('0 tasks');
		expect(plural(2, 'branch', 'branches')).toBe('2 branches');
	});
});
