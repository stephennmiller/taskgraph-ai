/**
 * @fileoverview Env vars that keep a child process from installing an update.
 *
 * `loop` sets a marker on every process it starts, and always sets
 * TASKGRAPH_SKIP_AUTO_UPDATE=1 as well. The CLI refuses to install when it
 * sees either one, so a session can't replace the CLI the loop runs on.
 */

/** Set to `1` on a process started by `loop` */
export const LOOP_CHILD_ENV = 'TASKGRAPH_LOOP_CHILD';

/** Set to `1` to skip the update check entirely */
export const SKIP_AUTO_UPDATE_ENV = 'TASKGRAPH_SKIP_AUTO_UPDATE';
