import type { contracts } from "@orcai/contracts";
import type { ContractRouterClient } from "@orpc/contract";
import type { EffectClient } from "@orpc/effect";
import { isDefinedError } from "@orpc/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { ORPCContext } from "./os";

/**
 * Every procedure as an effect, called in the caller's context so middlewares
 * and validation still apply. Typed from the contracts: the router's own type
 * depends on code that calls procedures.
 */
export type ProcedureClients = EffectClient<
	ContractRouterClient<typeof contracts, ORPCContext>
>;

export class Procedures extends Context.Service<Procedures, ProcedureClients>()(
	"Procedures",
) {}

/**
 * A call's declared error stays its failure; anything else is a defect. An
 * undeclared ORPCError defect still reaches the client with its own code.
 */
export const definedErrorsOnly = <A, E, R>(call: Effect.Effect<A, E, R>) =>
	call.pipe(
		Effect.catch((error) =>
			isDefinedError(error) ? Effect.fail(error) : Effect.die(error),
		),
	);
