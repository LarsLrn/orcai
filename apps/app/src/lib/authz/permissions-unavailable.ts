import { isUnavailable, SpiceDbError } from "@orcai/spice-db";
import * as Effect from "effect/Effect";
import * as AppErrors from "@/lib/effect/utils/errors";

/** SpiceDB could not be reached or did not answer in time, so the client may retry. */
export const permissionsUnavailable = (cause: SpiceDbError) =>
	new AppErrors.UnavailableError({
		reason: "PERMISSIONS_UNAVAILABLE",
		message: "Permissions could not be checked right now. Try again shortly.",
		cause,
	});

/** Fails with {@link permissionsUnavailable} for an unreachable SpiceDB; other SpiceDB failures stay. */
export const withPermissionsUnavailable = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
) =>
	effect.pipe(
		Effect.mapError((error) =>
			error instanceof SpiceDbError && isUnavailable(error)
				? permissionsUnavailable(error)
				: error,
		),
	);
