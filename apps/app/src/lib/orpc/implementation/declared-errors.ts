import type { base } from "@orcai/contracts";
import type {
	QuotaDeniedError,
	QuotaUnavailableError,
	QuotaWriteFailedError,
} from "@orcai/quota";
import type { ORPCErrorConstructorMap } from "@orpc/server";
import * as Effect from "effect/Effect";
import type * as AppErrors from "@/lib/effect/utils/errors";

/** The constructors of the errors every procedure declares. */
export type DeclaredErrorConstructors = ORPCErrorConstructorMap<
	(typeof base)["~orpc"]["errorMap"]
>;

/**
 * The declared oRPC error of each expected domain error, keyed by its tag.
 * Clients get the reason, params and data; the domain error stays the cause,
 * whose message the Assistant reads. Pick the tags an operation fails with
 * for `Effect.catchTags`, with `Effect.die` as its fallback so only the rest
 * dies.
 */
export const declaredErrors = (errors: DeclaredErrorConstructors) => ({
	NotFoundError: (error: AppErrors.NotFoundError) =>
		Effect.fail(
			errors.NOT_FOUND({
				data: {
					reason: error.reason,
					entity: error.entity,
				},
				cause: error,
			}),
		),
	UnauthorizedError: (error: AppErrors.UnauthorizedError) =>
		Effect.fail(
			errors.UNAUTHORIZED({
				data: {
					reason: error.reason,
				},
				cause: error,
			}),
		),
	ForbiddenError: (error: AppErrors.ForbiddenError) =>
		Effect.fail(
			errors.FORBIDDEN({
				data: {
					...error.data,
					allowed: false,
					reason: error.reason,
					params: error.params,
				},
				cause: error,
			}),
		),
	BadRequestError: (error: AppErrors.BadRequestError) =>
		Effect.fail(
			errors.BAD_REQUEST({
				data: {
					reason: error.reason,
					params: error.params,
				},
				cause: error,
			}),
		),
	ConflictError: (error: AppErrors.ConflictError) =>
		Effect.fail(
			errors.CONFLICT({
				data: {
					reason: error.reason,
					params: error.params,
				},
				cause: error,
			}),
		),
	UnavailableError: (error: AppErrors.UnavailableError) =>
		Effect.fail(
			errors.SERVICE_UNAVAILABLE({
				data: {
					reason: error.reason,
					params: error.params,
				},
				cause: error,
			}),
		),
	QuotaDeniedError: (error: QuotaDeniedError) =>
		Effect.fail(
			errors.BAD_REQUEST({
				data: {
					reason: error.reason,
				},
				cause: error,
			}),
		),
	QuotaUnavailableError: (error: QuotaUnavailableError) =>
		Effect.fail(quotaCheckFailed(errors, error)),
	QuotaWriteFailedError: (error: QuotaWriteFailedError) =>
		Effect.fail(quotaCheckFailed(errors, error)),
});

// The cause stays in the server's log.
const quotaCheckFailed = (
	errors: DeclaredErrorConstructors,
	error: QuotaUnavailableError | QuotaWriteFailedError,
) =>
	errors.SERVICE_UNAVAILABLE({
		data: {
			reason: "QUOTA_CHECK_FAILED",
		},
		cause: error,
	});
