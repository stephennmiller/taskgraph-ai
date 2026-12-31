import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger, LogLevel } from './logger.js';

describe('Logger', () => {
	const spies = () => ({
		log: vi.spyOn(console, 'log').mockImplementation(() => {}),
		warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
		error: vi.spyOn(console, 'error').mockImplementation(() => {})
	});
	let out: ReturnType<typeof spies>;

	beforeEach(() => {
		for (const name of [
			'TASKGRAPH_SILENT',
			'TM_SILENT',
			'TASKGRAPH_LOG_LEVEL',
			'TM_LOG_LEVEL',
			'NO_COLOR',
			'TASKGRAPH_NO_COLOR'
		]) {
			vi.stubEnv(name, undefined);
		}
		out = spies();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it('sends errors and warnings to stderr and drops what is below its level', () => {
		const logger = new Logger({ level: LogLevel.WARN, colors: false });

		logger.debug('Debug');
		logger.info('Info');
		logger.warn('Warning');
		logger.error('Error');

		expect(out.log).not.toHaveBeenCalled();
		expect(out.warn.mock.calls).toEqual([['Warning']]);
		expect(out.error.mock.calls).toEqual([['Error']]);
	});

	it('prints nothing at level SILENT', () => {
		const logger = new Logger({ level: LogLevel.SILENT });

		logger.error('Error');
		logger.info('Info');

		expect(out.error).not.toHaveBeenCalled();
		expect(out.log).not.toHaveBeenCalled();
	});

	it("puts a child's prefix in front of its messages", () => {
		const parent = new Logger({ level: LogLevel.INFO, colors: false });

		parent.child('child').info('Message');

		expect(out.log.mock.calls).toEqual([['[child] Message']]);
	});

	it('adds the time and any extra arguments', () => {
		const logger = new Logger({
			level: LogLevel.INFO,
			colors: false,
			timestamp: true
		});

		logger.info('Message', { key: 'value' }, 'more');

		const [[line]] = out.log.mock.calls;
		expect(line).toMatch(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
		expect(line).toContain('"key": "value"');
		expect(line).toMatch(/more$/);
	});

	it('takes its level from TASKGRAPH_LOG_LEVEL', () => {
		vi.stubEnv('TASKGRAPH_LOG_LEVEL', 'DEBUG');

		expect(new Logger().getConfig().level).toBe(LogLevel.DEBUG);
	});
});
