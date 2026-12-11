/**
 * Retry helper for transient Postgres connection failures.
 *
 * The database lives on a remote host, so idle pooled sockets occasionally get
 * reset (ECONNRESET) after a network blip or a server-side idle kill. Those
 * failures are safe to retry once; permanent errors (bad SQL, constraints)
 * are re-thrown immediately.
 */

const TRANSIENT_CODES = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"ECONNABORTED",
	"EPIPE",
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENOTFOUND",
	"08000", // connection_exception
	"08001", // sqlclient_unable_to_establish_sqlconnection
	"08003", // connection_does_not_exist
	"08006", // connection_failure
	"57P01", // admin_shutdown
	"57P02", // crash_shutdown
	"57P03", // cannot_connect_now
]);

function errorCode(error: unknown): string | undefined {
	let current: unknown = error;
	// Drizzle wraps driver errors in DrizzleQueryError.cause.
	for (let depth = 0; depth < 5 && current; depth++) {
		const candidate = current as { code?: unknown; cause?: unknown };
		if (typeof candidate.code === "string") return candidate.code;
		current = candidate.cause;
	}
	return undefined;
}

export function isTransientDbError(error: unknown): boolean {
	const code = errorCode(error);
	return code !== undefined && TRANSIENT_CODES.has(code);
}

export async function withDbRetry<T>(
	fn: () => Promise<T>,
	attempts = 3,
): Promise<T> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return await fn();
		} catch (error) {
			lastError = error;
			if (!isTransientDbError(error) || attempt === attempts) throw error;
			console.warn(
				`[db] transient error (${errorCode(error)}), retrying (${attempt}/${attempts - 1})`,
			);
			await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
		}
	}
	throw lastError;
}
