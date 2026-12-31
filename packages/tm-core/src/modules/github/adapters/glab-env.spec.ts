import { describe, expect, it } from 'vitest';
import { envTokenHost, glabEnv } from './glab-env.js';

describe('glabEnv', () => {
	const tokens = {
		GITLAB_TOKEN: 'a',
		GITLAB_ACCESS_TOKEN: 'b',
		OAUTH_TOKEN: 'c'
	};

	it('withholds the tokens from a host only the git remote names', () => {
		expect(glabEnv('gitlab.evil.test', { ...tokens, PATH: '/bin' })).toEqual({
			PATH: '/bin'
		});
	});

	it('keeps them for gitlab.com, and for the host GITLAB_HOST names', () => {
		expect(glabEnv('gitlab.com', tokens)).toEqual(tokens);
		const env = { ...tokens, GITLAB_HOST: 'https://gitlab.example.com:8443/x' };
		expect(envTokenHost(env)).toBe('gitlab.example.com');
		expect(glabEnv('gitlab.example.com', env)).toEqual(env);
		expect(glabEnv('gitlab.com', env)).toEqual({
			GITLAB_HOST: env.GITLAB_HOST
		});
	});
});
