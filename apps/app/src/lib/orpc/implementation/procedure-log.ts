import { sqlDiagnostics } from "@orcai/db";
import { logFailure } from "@orcai/observability";
import { toORPCError } from "@orpc/server";
import { isAbortError } from "@orpc/shared";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { isClientErrorCode } from "@/lib/effect/services/client-error-code";

/** Logs a failed procedure: client errors at info, everything else at error, client aborts not at all. */
export const logProcedureError = (error: unknown): Effect.Effect<void> => {
	if (isAbortError(error)) {
		return Effect.void;
	}

	const orpcError = toORPCError(error);
	const failure = orpcError.cause ?? orpcError;
	return logFailure("ORPC procedure failed", failure, {
		expected: isClientErrorCode(orpcError.code),
	}).pipe(
		Effect.annotateLogs({
			"orpc.error.code": orpcError.code,
			// Also for a domain error that stands in for a database failure.
			...sqlDiagnostics(failure),
			...sqlDiagnostics(
				Predicate.hasProperty(failure, "cause") ? failure.cause : undefined,
			),
		}),
	);
};
