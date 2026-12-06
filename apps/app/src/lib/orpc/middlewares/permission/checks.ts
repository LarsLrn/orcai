import type { AuthzEntityType } from "@orcai/core";
import type { EntityIdFor } from "@orcai/spice-db";
import { permittedEntityIds } from "@orcai/spice-db";
import { middlewareGen } from "@orpc/effect";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { permissionDenied } from "@/lib/authz/permission-denied";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import { readRevision } from "@/lib/authz/zed-token";
import * as AppErrors from "@/lib/effect/utils/errors";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { unique } from "@/lib/utils/array-utils";
import { permissionBase, requirePermission } from "./core";
import type {
	CheckManyPermissionInputFor,
	CheckPermissionInput,
} from "./types";

const normalizeEntityIds = <Entity extends AuthzEntityType>(
	entityIds: readonly EntityIdFor<Entity>[],
) => unique(entityIds);

// Named on the generator: `adaptInput` copies that name, not a decorated one.
export const checkPermissionMiddleware = permissionBase.middleware(
	middlewareGen(function* checkPermission(opts, input: CheckPermissionInput) {
		const declared = declaredErrors(opts.errors);
		yield* requirePermission({
			...input,
			userId: opts.context.auth.user.id,
			zedToken: readRevision(opts.context, input),
		}).pipe(
			Effect.catchTags(
				Struct.pick(declared, [
					"ForbiddenError",
					"UnavailableError",
				]),
				Effect.die,
			),
		);
		return yield* opts.next();
	}),
);

export const checkManyPermissionMiddleware = <Entity extends AuthzEntityType>(
	entityType: Entity,
) =>
	permissionBase.middleware(
		middlewareGen(function* checkManyPermissions(
			opts,
			input: CheckManyPermissionInputFor<Entity>,
		) {
			const declared = declaredErrors(opts.errors);
			const zedToken = readRevision(opts.context, input);
			const requestedIds = normalizeEntityIds(input.entityIds);

			const permittedIds = yield* permittedEntityIds({
				entityIds: requestedIds,
				entityType,
				permission: input.permission,
				userId: opts.context.auth.user.id,
				zedToken,
			}).pipe(
				withPermissionsUnavailable,
				Effect.catchTags(
					Struct.pick(declared, [
						"UnavailableError",
					]),
					Effect.die,
				),
			);

			if (requestedIds.some((id) => !permittedIds.has(id))) {
				return yield* declared.ForbiddenError(
					permissionDenied({
						entityType,
						permission: input.permission,
						zedToken,
					}),
				);
			}

			if (requestedIds.length === 0) {
				return yield* declared.BadRequestError(
					new AppErrors.BadRequestError({
						reason: "ENTITY_IDS_REQUIRED",
						message: "No valid entity IDs provided",
					}),
				);
			}

			return yield* opts.next({
				context: {
					allowedIds: requestedIds,
				},
			});
		}),
	);
