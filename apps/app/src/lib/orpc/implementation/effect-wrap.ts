import { withActiveSpan } from "@orcai/observability";
import { mapEffectErrors } from "./error-mapping";
import type { AppEffectContext } from "./os";

/**
 * The `effect/wrap` of every request: each handler and middleware runs under
 * the caller's span, and its failure is mapped to an oRPC error.
 */
export const effectWrap: NonNullable<AppEffectContext["effect/wrap"]> = (
	effect,
) => mapEffectErrors(withActiveSpan(effect));
