/**
 * @fileoverview The environment `glab` runs in for one host
 */

/** `glab` reads a token from these for any host it is pointed at */
const TOKEN_VARS = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN'];

/** The host a token in the environment is for, as `glab` picks its default */
export function envTokenHost(env: NodeJS.ProcessEnv = process.env): string {
	const host = env.GITLAB_HOST || env.GITLAB_URI || env.GL_HOST || 'gitlab.com';
	return host
		.replace(/^[a-z]+:\/\//i, '')
		.replace(/[:/].*$/, '')
		.toLowerCase();
}

/** The variable that holds a token for `hostname`, if one does */
export function envTokenVar(
	hostname: string,
	env: NodeJS.ProcessEnv = process.env
): string | undefined {
	return envTokenHost(env) === hostname
		? TOKEN_VARS.find((name) => env[name])
		: undefined;
}

/**
 * This process's environment, without its GitLab token unless the token is
 * for `hostname`: `origin` names the host, and older `glab` versions send
 * the token to whatever host that is. `glab auth login` tokens are kept per
 * host, so they still work
 */
export function glabEnv(
	hostname: string,
	env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
	if (envTokenHost(env) === hostname) return env;
	const rest = { ...env };
	for (const name of TOKEN_VARS) delete rest[name];
	return rest;
}
