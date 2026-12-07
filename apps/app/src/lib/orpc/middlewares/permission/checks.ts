import type { AuthzEntityType } from "@orcai/core";
import type { EntityIdFor } from "@orcai/spice-db";
import { permittedEntityIds } from "@orcai/spice-db";
import { middlewareGen } from "@orpc/effect";
import * as Effect from "effect/Effect";
import { permissionDenied } from "@/lib/authz/permission-denied";
import { readRevision } from "@/lib/authz/zed-token";
import * as AppErrors from "@/lib/effect/utils/errors";
import { declared, failDeclared } from "@/lib/orpc/implementation/declared";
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
		yield* requirePermission({
			...input,
			userId: opts.context.auth.user.id,
			zedToken: readRevision(opts.context, input),
		}).pipe(declared);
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
			const zedToken = readRevision(opts.context, input);
			const requestedIds = normalizeEntityIds(input.entityIds);

			const permittedIds = yield* permittedEntityIds({
				entityIds: requestedIds,
				entityType,
				permission: input.permission,
				userId: opts.context.auth.user.id,
				zedToken,
			}).pipe(declared);

			if (requestedIds.some((id) => !permittedIds.has(id))) {
				return yield* Effect.fail(
					permissionDenied({
						entityType,
						permission: input.permission,
						zedToken,
					}),
				).pipe(declared);
			}

			if (requestedIds.length === 0) {
				return yield* failDeclared(AppErrors.BadRequestError, {
					reason: "ENTITY_IDS_REQUIRED",
					message: "No valid entity IDs provided",
				});
			}

			return yield* opts.next({
				context: {
					allowedIds: requestedIds,
				},
			});
		}),
	);
