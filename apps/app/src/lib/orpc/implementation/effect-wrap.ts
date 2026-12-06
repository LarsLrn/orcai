import { logErrorCause, withActiveSpan } from "@orcai/observability";
import { ORPCError } from "@orpc/server";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type { AppEffectContext } from "./os";

/** oRPC answers a cause with its first error, so an oRPC error can hide a defect behind it. */
const hidesDefect = (cause: Cause.Cause<unknown>) => {
	const answered = Cause.squash(cause);
	return (
		answered instanceof ORPCError &&
		cause.reasons.some(
			(reason) =>
				Cause.isDieReason(reason) && !(reason.defect instanceof ORPCError),
		)
	);
};

/**
 * The `effect/wrap` of every request: each handler and middleware runs under
 * the caller's span, and a defect its answer hides is reported here.
 */
export const effectWrap: NonNullable<AppEffectContext["effect/wrap"]> = (
	effect,
) =>
	withActiveSpan(
		effect.pipe(
			Effect.tapCauseIf(hidesDefect, (cause) =>
				// The report cannot change the answer, even if a logger throws.
				Effect.suspend(() =>
					logErrorCause("ORPC procedure defect", cause),
				).pipe(Effect.ignoreCause),
			),
		),
	);
