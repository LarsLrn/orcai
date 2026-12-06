import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import { SqlError } from "effect/sql";

/** The SqlError behind `error`, also when Drizzle wraps it. */
export const sqlFailure = (error: unknown): SqlError.SqlError | undefined => {
	const failure =
		error instanceof EffectDrizzleQueryError && Cause.isCause(error.cause)
			? Cause.squash(error.cause)
			: error;
	return failure instanceof SqlError.SqlError ? failure : undefined;
};

/** The violated constraint when `error` is a unique violation. */
export const uniqueViolationConstraint = (
	error: unknown,
): string | undefined => {
	const reason = sqlFailure(error)?.reason;
	return reason?._tag === "UniqueViolation" ? reason.constraint : undefined;
};

/** Whether `error` is a lock wait that ran past `lock_timeout`. */
export const isLockTimeout = (error: unknown) =>
	sqlFailure(error)?.reason._tag === "LockTimeoutError";

/**
 * What a log may keep of a database failure behind `error`: the reason, the
 * SQL state and the constraint, never the statement or its parameters.
 */
export const sqlDiagnostics = (error: unknown) => {
	const reason = sqlFailure(error)?.reason;
	if (reason === undefined) return {};
	const sqlState =
		Predicate.hasProperty(reason.cause, "code") &&
		typeof reason.cause.code === "string"
			? reason.cause.code
			: undefined;
	return {
		"db.error.reason": reason._tag,
		...(sqlState !== undefined && {
			"db.response.status_code": sqlState,
		}),
		...(reason._tag === "UniqueViolation" && {
			"db.constraint": reason.constraint,
		}),
	};
};
