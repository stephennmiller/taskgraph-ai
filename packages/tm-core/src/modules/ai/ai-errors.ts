/**
 * @fileoverview How the AI service reads provider errors: which to retry,
 * which stop the call, and the message to show.
 */

// A call that timed out or was cancelled; no retry or other role should run
export function isAbort(error: any): boolean {
	return error?.name === 'TimeoutError' || error?.name === 'AbortError';
}

export function isRetryableError(error: any): boolean {
	const errorMessage = error?.message?.toLowerCase() || '';
	// A call we gave up on stays given up; retrying would wait out the limit again
	if (isAbort(error) || errorMessage.includes('aborted')) {
		return false;
	}
	// The AI SDK already retried it (up to 3 calls); retrying again makes it 9
	if (
		error?.name === 'AI_RetryError' ||
		error?.cause?.name === 'AI_RetryError'
	) {
		return false;
	}
	return (
		errorMessage.includes('rate limit') ||
		errorMessage.includes('overloaded') ||
		errorMessage.includes('service temporarily unavailable') ||
		errorMessage.includes('timeout') ||
		errorMessage.includes('network error') ||
		error?.status === 429 ||
		error?.status >= 500
	);
}

/**
 * Extracts a user-friendly error message from a potentially complex AI error object.
 * Prioritizes nested messages and falls back to the top-level message.
 */
export function extractErrorMessage(error: any): string {
	try {
		if (error?.data?.error?.message) {
			return error.data.error.message;
		}

		if (error?.error?.message) {
			return error.error.message;
		}

		if (typeof error?.responseBody === 'string') {
			try {
				const body = JSON.parse(error.responseBody);
				if (body?.error?.message) {
					return body.error.message;
				}
			} catch {
				// Ignore if responseBody is not valid JSON
			}
		}

		if (typeof error?.message === 'string' && error.message) {
			return error.message;
		}

		if (typeof error === 'string') {
			return error;
		}

		return 'An unknown AI service error occurred.';
	} catch {
		return 'Failed to extract error message.';
	}
}

/**
 * A sign-in, account-hold or billing error: every role uses the same account,
 * so trying another model fails the same way (#560). Provider errors wrap the
 * SDK error, which holds the details, as `cause`.
 */
export function isAccountError(error: any): boolean {
	for (let e = error, depth = 0; e && depth < 3; e = e.cause, depth++) {
		const kind = e.data?.errorKind;
		if (
			e.name === 'AI_LoadAPIKeyError' ||
			kind === 'billing_error' ||
			kind === 'account_on_hold'
		) {
			return true;
		}
	}
	return false;
}

/**
 * An error the next call would hit too, whatever it asks: an account problem
 * (isAccountError), or Claude Code missing or too old
 */
export function failsEveryCall(error: any): boolean {
	return (
		isAccountError(error) ||
		/^Claude Code (not found|.*\bis too old);/.test(error?.message ?? '')
	);
}

/** Claude Code's signed-out reply, whose own advice (`/login`) works only inside it */
export function isSignedOut(error: unknown): boolean {
	return /\bNot logged in\b|Please run \/login/i.test(
		(error as { message?: string } | null)?.message ?? ''
	);
}
