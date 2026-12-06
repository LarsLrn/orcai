import { logFailure } from "@orcai/observability";
import { toORPCError } from "@orpc/server";
import { isAbortError } from "@orpc/shared";
import * as Effect from "effect/Effect";
import { isClientErrorCode } from "@/lib/effect/services/client-error-code";

/** Logs a failed procedure: client errors at info, everything else at error, client aborts not at all. */
export const logProcedureError = (error: unknown): Effect.Effect<void> => {
	if (isAbortError(error)) {
		return Effect.void;
	}

	const orpcError = toORPCError(error);
	return logFailure("ORPC procedure failed", orpcError.cause ?? orpcError, {
		expected: isClientErrorCode(orpcError.code),
	}).pipe(
		Effect.annotateLogs({
			"orpc.error.code": orpcError.code,
		}),
	);
};
