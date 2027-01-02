import fs from 'node:fs';

/**
 * Whether `pid` runs, not counting a zombie: a killed process can stay one
 * until its new parent reaps it
 */
export function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	try {
		return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
	} catch {
		// On Linux a missing stat means the zombie was reaped after the kill check (#911); no /proc elsewhere
		return process.platform !== 'linux';
	}
}
