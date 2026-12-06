import type { SpiceDbError } from "@orcai/spice-db";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import {
	type DeclaredErrorConstructors,
	declaredErrors,
} from "./declared-errors";

/** A handler's permission read: an unreachable SpiceDB answers 503, any other failure dies. */
export const permissionRead =
	(errors: DeclaredErrorConstructors) =>
	<A, R>(read: Effect.Effect<A, SpiceDbError | EffectDrizzleQueryError, R>) =>
		read.pipe(
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"UnavailableError",
				]),
				Effect.die,
			),
		);
