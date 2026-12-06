import { withActiveSpan } from "@orcai/observability";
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
