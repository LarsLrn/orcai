import { contracts } from "@orcai/contracts";
import { DB } from "@orcai/db";
import { organizationIdSchema, userIdSchema } from "@orcai/schema";
import { middlewareGen } from "@orpc/effect";
import { implement } from "@orpc/server";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import type { Auth } from "@/lib/auth/auth";
import { requireSignedIn, signedInSession } from "@/lib/auth/signed-in";
import * as AppErrors from "@/lib/effect/utils/errors";
import { isInstanceAdminRole } from "@/lib/instance/instance-role";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import type { AppEffectContext } from "@/lib/orpc/implementation/os";
import { withName } from "@/lib/orpc/middlewares/utils";
import type { AuthContext } from ".";

type IncomingAuth = {
	isAuthenticated?: boolean;
	session?: Auth["$Infer"]["Session"]["session"];
	user?: Auth["$Infer"]["Session"]["user"];
};

/** Middleware with the errors the contracts declare. */
const base = implement(contracts);

/** The session a surrounding procedure already resolved, so a nested procedure call keeps it. */
const resolvedAuth = (auth: IncomingAuth | undefined) =>
	auth?.isAuthenticated === true && auth.session && auth.user
		? auth
		: undefined;

export const requiredAuthMiddleware = withName(
	base
		.$context<
			AppEffectContext & {
				reqHeaders?: Headers | undefined;
				auth?: IncomingAuth;
			}
		>()
		.middleware(
			middlewareGen(function* (opts) {
				const declared = declaredErrors(opts.errors);
				const headers = opts.context.reqHeaders;
				if (!headers) {
					return yield* declared.BadRequestError(
						new AppErrors.BadRequestError({
							reason: "REQUEST_HEADERS_REQUIRED",
							message: "Request headers are required for authentication.",
						}),
					);
				}

				const resolved = resolvedAuth(opts.context.auth);
				const { session, user } = yield* (
					resolved ? requireSignedIn(resolved) : signedInSession(headers)
				).pipe(
					Effect.catchTags(
						Struct.pick(declared, [
							"UnauthorizedError",
							"ForbiddenError",
						]),
						Effect.die,
					),
				);
				const activeOrganizationId = session.activeOrganizationId;

				return yield* opts.next({
					context: {
						reqHeaders: headers,
						auth: {
							isAuthenticated: true as const,
							session: {
								...session,
								activeOrganizationId:
									activeOrganizationId == null
										? undefined
										: organizationIdSchema.parse(activeOrganizationId),
							},
							user: {
								...user,
								id: userIdSchema.parse(user.id),
							},
						},
					} satisfies AuthContext,
				});
			}),
		),
	"requiredAuth",
);

export const requirePreferencesMiddleware = withName(
	base.$context<AppEffectContext & AuthContext>().middleware(
		middlewareGen(function* (opts) {
			const db = yield* DB;

			const userPrefs = yield* db.query.user
				.findFirst({
					where: {
						id: {
							eq: opts.context.auth.user.id,
						},
					},
					columns: {
						preferences: true,
					},
				})
				.pipe(
					Effect.flatMap((prefs) =>
						Effect.fromNullishOr(prefs).pipe(
							Effect.mapError(
								() =>
									new AppErrors.NotFoundError({
										reason: "USER_PREFERENCES_NOT_FOUND",
										id: opts.context.auth.user.id,
										message: "User preferences not found",
									}),
							),
						),
					),
					Effect.catchTags(
						Struct.pick(declaredErrors(opts.errors), [
							"NotFoundError",
						]),
						Effect.die,
					),
				);

			return yield* opts.next({
				context: {
					preferences: userPrefs.preferences,
				},
			});
		}),
	),
	"requirePreferences",
);

/** Requires the instance admin role on `user.role`, which grants nothing inside an organisation. */
export const requireInstanceAdminMiddleware = withName(
	base.$context<AppEffectContext & AuthContext>().middleware(
		middlewareGen(function* (opts) {
			if (!isInstanceAdminRole(opts.context.auth.user.role)) {
				return yield* declaredErrors(opts.errors).ForbiddenError(
					new AppErrors.ForbiddenError({
						reason: "INSTANCE_ADMIN_REQUIRED",
						message: "This action requires the instance administrator.",
						data: {
							permission: "administer_instance",
							entityType: "instance",
						},
					}),
				);
			}

			return yield* opts.next();
		}),
	),
	"requireInstanceAdmin",
);
