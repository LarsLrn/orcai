import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import {
	findLatestDataExport,
	requestDataExport,
} from "@/lib/data-export/data-export";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";

const latestDataExport = authed.dataExport.latest.effect(function* ({
	context,
}) {
	return {
		data:
			(yield* findLatestDataExport(context.auth.user.id).pipe(Effect.orDie)) ??
			null,
	};
});

const createDataExport = authed.dataExport.request.effect(function* ({
	context,
	errors,
}) {
	return {
		data: yield* requestDataExport(context.auth.user.id).pipe(
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"ConflictError",
				]),
				Effect.die,
			),
		),
	};
});

export const dataExportRouter = {
	latest: latestDataExport,
	request: createDataExport,
};
