import { withActiveSpan } from "@orcai/observability";
import { toORPCError } from "@orpc/server";
import { isAbortError } from "@orpc/shared";
import * as Effect from "effect/Effect";
import type { AppEffectContext } from "./os";
import { logProcedureError } from "./procedure-log";

/** For `onError` in the client interceptors: logs each failed procedure once with the call's services, under the active span. */
export const logFailedProcedure = (
	error: unknown,
	{
		context,
	}: {
		readonly context: AppEffectContext;
	},
) => {
	Effect.runForkWith(context["effect/context"])(
		withActiveSpan(logProcedureError(error)),
	);
};

/** For the server-side client's interceptors: as over HTTP, a defect reaches the caller as INTERNAL_SERVER_ERROR, while an abort stays an abort. */
export const defectsAsInternalErrors = <T>({
	next,
}: {
	readonly next: () => Promise<T>;
}) =>
	next().catch((error: unknown) => {
		throw isAbortError(error) ? error : toORPCError(error);
	});
