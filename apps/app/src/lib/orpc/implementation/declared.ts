import {
	BadRequest,
	Conflict,
	Forbidden,
	NotFound,
	ServiceUnavailable,
	Unauthorized,
} from "@orcai/contracts";
import {
	QuotaDeniedError,
	QuotaUnavailableError,
	QuotaWriteFailedError,
} from "@orcai/quota";
import type { AnyErrorParams, ErrorReason } from "@orcai/schema";
import { isUnavailable, SpiceDbError } from "@orcai/spice-db";
import { isDefinedError } from "@orpc/server";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { permissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import * as AppErrors from "@/lib/effect/utils/errors";

const reasoned = (error: {
	readonly reason: ErrorReason;
	readonly params?: AnyErrorParams;
}) => ({
	reason: error.reason,
	params: error.params,
});

// The cause stays in the server's log.
const quotaCheckFailed = (
	cause: QuotaUnavailableError | QuotaWriteFailedError,
) =>
	new ServiceUnavailable({
		data: {
			reason: "QUOTA_CHECK_FAILED",
		},
		cause,
	});

/**
 * The declared error a domain error answers with. Clients get the reason,
 * params and data; the domain error stays the cause, whose message the
 * Assistant reads.
 */
const answerOf = Match.type<unknown>().pipe(
	// Already declared, so a second `declared` keeps it.
	Match.whenOr(
		Match.instanceOf(NotFound),
		Match.instanceOf(Unauthorized),
		Match.instanceOf(Forbidden),
		Match.instanceOf(BadRequest),
		Match.instanceOf(Conflict),
		Match.instanceOf(ServiceUnavailable),
		(error) => error,
	),
	Match.when(
		Match.instanceOf(AppErrors.NotFoundError),
		(error) =>
			new NotFound({
				data: {
					reason: error.reason,
					entity: error.entity,
				},
				cause: error,
			}),
	),
	Match.when(
		Match.instanceOf(AppErrors.UnauthorizedError),
		(error) =>
			new Unauthorized({
				data: {
					reason: error.reason,
				},
				cause: error,
			}),
	),
	Match.when(
		Match.instanceOf(AppErrors.ForbiddenError),
		(error) =>
			new Forbidden({
				data: {
					...error.data,
					allowed: false,
					...reasoned(error),
				},
				cause: error,
			}),
	),
	Match.when(
		Match.instanceOf(AppErrors.BadRequestError),
		(error) =>
			new BadRequest({
				data: reasoned(error),
				cause: error,
			}),
	),
	Match.when(
		Match.instanceOf(AppErrors.ConflictError),
		(error) =>
			new Conflict({
				data: reasoned(error),
				cause: error,
			}),
	),
	Match.when(
		Match.instanceOf(AppErrors.UnavailableError),
		(error) =>
			new ServiceUnavailable({
				data: reasoned(error),
				cause: error,
			}),
	),
	Match.when(
		Match.instanceOf(QuotaDeniedError),
		(error) =>
			new BadRequest({
				data: {
					reason: error.reason,
				},
				cause: error,
			}),
	),
	Match.when(Match.instanceOf(QuotaUnavailableError), quotaCheckFailed),
	Match.when(Match.instanceOf(QuotaWriteFailedError), quotaCheckFailed),
	// A rejected token or request is a defect.
	Match.when(Match.instanceOf(SpiceDbError), (error) => {
		if (!isUnavailable(error)) return undefined;
		const unavailable = permissionsUnavailable(error);
		return new ServiceUnavailable({
			data: reasoned(unavailable),
			cause: unavailable,
		});
	}),
	Match.orElse(() => undefined),
);

/**
 * A domain error, or an unreachable SpiceDB, fails as its declared error. A
 * declared error, also a nested procedure's, stays its failure. Anything else
 * dies: an undeclared oRPC error still answers its own code, the rest 500.
 */
export const declared = <A, E, R>(self: Effect.Effect<A, E, R>) =>
	self.pipe(
		Effect.catch((error) => {
			const answer = isDefinedError(error) ? error : answerOf(error);
			return answer ? Effect.fail(answer) : Effect.die(error);
		}),
	);

/** Fails with a new domain error as its declared error. */
export const failDeclared = <Props, DomainError>(
	Domain: new (props: Props) => DomainError,
	props: Props,
) => Effect.fail(new Domain(props)).pipe(declared);
