import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { v1 } from "@authzed/authzed-node";
import { base } from "@orcai/contracts";
import { DB, dbSchema } from "@orcai/db";
import {
	QuotaDeniedError,
	QuotaUnavailableError,
	QuotaWriteFailedError,
} from "@orcai/quota";
import { SpiceDbError, SpiceDbService } from "@orcai/spice-db";
import { headZedToken } from "@orcai/spice-db/testing";
import { rejection } from "@orcai/testing";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { call, implement, ORPCError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { eq } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { SqlError } from "effect/sql";
import { z } from "zod/v4";
import {
	AssistantToolError,
	runAssistantTool,
	toolErrorText,
} from "@/lib/ai/tools/tool-error";
import * as AppErrors from "@/lib/effect/utils/errors";
import {
	definedErrorsOnly,
	Procedures,
} from "@/lib/orpc/implementation/procedures";
import { router } from "@/lib/orpc/router";
import {
	type Actor,
	appIntegration,
	TIMEOUT,
} from "@/lib/testing/app-integration";
import { declaredErrors } from "./declared-errors";
import { sharedHandlerOptions } from "./handler";
import type { ORPCContext } from "./os";

const { run, organizationWith, procedureOptions, instanceAdmin, createAsset } =
	appIntegration();

const procedures = await run(Procedures);

const logged: string[] = [];
const logger = Logger.make(({ logLevel, message }) => {
	logged.push(`${logLevel} ${(message as unknown[]).join(" ")}`);
});

beforeEach(() => {
	logged.length = 0;
});

let hanging = Promise.withResolvers<void>();

/** Failures no procedure of the app can be made to produce here. */
const scriptedContract = {
	quotaDenied: base.input(z.object({})),
	quotaUnavailable: base.input(z.object({})),
	quotaWriteFailed: base.input(z.object({})),
	defect: base.input(z.object({})),
	invalidOutput: base.input(z.object({})).output(
		z.object({
			name: z.string().max(3),
		}),
	),
	hangs: base.input(z.object({})),
	notFoundEntity: base.input(z.object({})),
	conflictParams: base.input(z.object({})),
	uniqueViolation: base.input(z.object({})),
	nestedUndeclared: base.input(z.object({})),
};

const scripted = implement(scriptedContract).$context<ORPCContext>();

const scriptedRouter = {
	quotaDenied: scripted.quotaDenied.effect(function* ({ errors }) {
		return yield* declaredErrors(errors).QuotaDeniedError(
			new QuotaDeniedError({
				reason: "QUOTA_EXHAUSTED",
				message: "The pool is used up.",
			}),
		);
	}),
	quotaUnavailable: scripted.quotaUnavailable.effect(function* ({ errors }) {
		return yield* declaredErrors(errors).QuotaUnavailableError(
			new QuotaUnavailableError({
				message: "The ledger could not be read.",
				cause: new Error("connection refused"),
			}),
		);
	}),
	quotaWriteFailed: scripted.quotaWriteFailed.effect(function* ({ errors }) {
		return yield* declaredErrors(errors).QuotaWriteFailedError(
			new QuotaWriteFailedError({
				message: "The ledger could not be written.",
				cause: new Error("connection refused"),
			}),
		);
	}),
	defect: scripted.defect.effect(function* () {
		return yield* Effect.die(new Error("secret internal detail"));
	}),
	invalidOutput: scripted.invalidOutput.handler(() => ({
		name: "too long",
	})),
	hangs: scripted.hangs.effect(function* () {
		hanging.resolve();
		return yield* Effect.never;
	}),
	notFoundEntity: scripted.notFoundEntity.effect(function* ({ errors }) {
		return yield* declaredErrors(errors).NotFoundError(
			new AppErrors.NotFoundError({
				reason: "ASSET_NOT_FOUND",
				entity: "asset",
				message: "Asset not found",
			}),
		);
	}),
	conflictParams: scripted.conflictParams.effect(function* ({ errors }) {
		return yield* declaredErrors(errors).ConflictError(
			new AppErrors.ConflictError({
				reason: "BLOCK_USED_BY_LISTED_BOTS",
				params: {
					botNames: [
						"Helper",
					],
				},
				message: "Bots use this block",
			}),
		);
	}),
	// A unique violation no handler translates, which dies at the edge.
	uniqueViolation: scripted.uniqueViolation.effect(function* () {
		return yield* Effect.die(
			new SqlError.SqlError({
				reason: new SqlError.UniqueViolation({
					constraint: "scripted_unique",
					message: 'Failed query: insert into "scripted" values ($1)',
					cause: Object.assign(new Error("duplicate key value"), {
						code: "23505",
					}),
				}),
			}),
		);
	}),
	// A nested call whose own input validation fails, an error no procedure declares.
	nestedUndeclared: scripted.nestedUndeclared.effect(function* ({ context }) {
		return yield* (yield* Procedures).group
			.find(
				{
					id: "not-a-uuid" as never,
				},
				{
					context,
				},
			)
			.pipe(definedErrorsOnly);
	}),
};

const routers = {
	app: router,
	scripted: scriptedRouter,
};

/** One call as either transport sends it. */
type Call = {
	router?: keyof typeof routers;
	/** The RPC path, like `group/find`. */
	rpc: string;
	openapi: {
		method: "GET" | "POST" | "PUT";
		path: string;
	};
	input: Record<string, unknown>;
};

const transports = {
	rpc: (call: Call, signal?: AbortSignal) => ({
		handler: new RPCHandler(
			routers[call.router ?? "app"],
			sharedHandlerOptions(),
		),
		prefix: "/api/rpc" as const,
		request: new Request(`http://localhost/api/rpc/${call.rpc}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
			},
			body: JSON.stringify({
				json: call.input,
			}),
			signal,
		}),
		errorOf: (body: { json: unknown }) => body.json,
	}),
	openapi: (call: Call, signal?: AbortSignal) => ({
		handler: new OpenAPIHandler(
			routers[call.router ?? "app"],
			sharedHandlerOptions(),
		),
		prefix: "/api/doc" as const,
		request: new Request(`http://localhost/api/doc${call.openapi.path}`, {
			method: call.openapi.method,
			...(call.openapi.method !== "GET" && {
				headers: {
					"content-type": "application/json",
				},
				body: JSON.stringify(call.input),
			}),
			signal,
		}),
		errorOf: (body: unknown) => body,
	}),
};

/** What a client receives over `transport`, and how the server logged it. */
const answer = async (
	transport: keyof typeof transports,
	call: Call,
	context: ORPCContext,
	signal?: AbortSignal,
) => {
	const { handler, prefix, request, errorOf } = transports[transport](
		call,
		signal,
	);
	const { response } = await handler.handle(request, {
		prefix,
		context,
	});
	if (!response) throw new Error(`No procedure matched ${call.rpc}`);
	return {
		status: response.status,
		error: errorOf(await response.json()),
		logged: [
			...logged,
		],
	};
};

const unreachable = v1.NewClient(
	"unreachable",
	"127.0.0.1:1",
	v1.ClientSecurity.INSECURE_PLAINTEXT_CREDENTIALS,
).promises;

afterAll(() => {
	unreachable.close();
});

type Services = ORPCContext["effect/context"];

/** Services whose SpiceDB cannot be reached. */
const spiceDbDown = (services: Services) =>
	Context.add(services, SpiceDbService, {
		spice: unreachable,
	});

const databaseDefect = new Error("secret internal detail");

/** Services whose database throws on any use, a defect rather than a failure. */
const databaseThrows = (services: Services) =>
	Context.add(
		services,
		DB,
		new Proxy(
			{},
			{
				get: () => {
					throw databaseDefect;
				},
			},
		) as never,
	);

const setup = async () => {
	const {
		organizationId,
		actors: [admin, member],
		zedToken,
	} = await organizationWith([
		"admin",
		"member",
	]);

	/** The context the HTTP handler builds for `actor`'s request. */
	const contextOf = async (
		actor: Actor,
		options: {
			signedIn?: boolean;
			zedToken?: string;
			services?: (services: Services) => Services;
		} = {},
	): Promise<ORPCContext> => {
		const { context } = await procedureOptions(
			actor,
			options.zedToken ?? zedToken,
		);
		const services = Context.add(
			context["effect/context"],
			Logger.CurrentLoggers,
			new Set([
				logger,
			]),
		);
		const request = {
			...context,
			auth: options.signedIn === false ? undefined : context.auth,
			"effect/context": options.services?.(services) ?? services,
		} satisfies ORPCContext & {
			auth: unknown;
		};
		return request;
	};

	return {
		contextOf,
		organizationId,
		admin,
		member,
		/** `admin` in a session with no active organisation. */
		outsideOrganizations: {
			...admin,
			session: {
				...admin.session,
				activeOrganizationId: null,
			},
		},
	};
};

const userMe: Call = {
	rpc: "user/me",
	openapi: {
		method: "GET",
		path: "/users/me",
	},
	input: {},
};

const instanceHealth: Call = {
	rpc: "health/instance",
	openapi: {
		method: "GET",
		path: "/health/instance",
	},
	input: {},
};

const groupFind = (id: string): Call => ({
	rpc: "group/find",
	openapi: {
		method: "GET",
		path: `/groups/${id}`,
	},
	input: {
		id,
	},
});

const assetFind = (id: string): Call => ({
	rpc: "asset/find",
	openapi: {
		method: "GET",
		path: `/assets/${id}`,
	},
	input: {
		id,
	},
});

const groupCreate = (name: string): Call => ({
	rpc: "group/create",
	openapi: {
		method: "POST",
		path: "/groups",
	},
	input: {
		name,
		description: null,
	},
});

const scriptedCall = (name: keyof typeof scriptedContract): Call => ({
	router: "scripted",
	rpc: name,
	openapi: {
		method: "POST",
		path: `/${name}`,
	},
	input: {},
});

const internalError = {
	status: 500,
	error: {
		defined: false,
		code: "INTERNAL_SERVER_ERROR",
		message: "Internal Server Error",
	},
	logged: [
		"Error ORPC procedure failed",
	],
};

describe.each([
	"rpc",
	"openapi",
] as const)("a failed procedure over %s", (transport) => {
	test(
		"the auth middleware answers a visitor 401 and a member outside the instance admin role 403",
		async () => {
			const { contextOf, member } = await setup();

			expect(
				await answer(
					transport,
					userMe,
					await contextOf(member, {
						signedIn: false,
					}),
				),
			).toEqual({
				status: 401,
				error: {
					defined: true,
					code: "UNAUTHORIZED",
					message: "Unauthorized access.",
					data: {
						reason: "AUTH_REQUIRED",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
			logged.length = 0;
			expect(
				await answer(transport, instanceHealth, await contextOf(member)),
			).toEqual({
				status: 403,
				error: {
					defined: true,
					code: "FORBIDDEN",
					message: "Forbidden access.",
					data: {
						reason: "INSTANCE_ADMIN_REQUIRED",
						allowed: false,
						permission: "administer_instance",
						entityType: "instance",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
		},
		TIMEOUT,
	);

	test(
		"the organisation gate answers a missing permission 403 with what it checked, and no active organisation 400",
		async () => {
			const { contextOf, member, outsideOrganizations } = await setup();

			expect(
				await answer(transport, groupCreate("Team"), await contextOf(member)),
			).toEqual({
				status: 403,
				error: {
					defined: true,
					code: "FORBIDDEN",
					message: "Forbidden access.",
					data: {
						reason: "PERMISSION_DENIED",
						allowed: false,
						permission: "manage_groups",
						entityType: "organization",
						zedToken: expect.any(String),
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
			logged.length = 0;
			expect(
				await answer(
					transport,
					groupFind(crypto.randomUUID()),
					await contextOf(outsideOrganizations),
				),
			).toEqual({
				status: 400,
				error: {
					defined: true,
					code: "BAD_REQUEST",
					message: "Bad request.",
					data: {
						reason: "ACTIVE_ORGANIZATION_REQUIRED",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
		},
		TIMEOUT,
	);

	test(
		"the permission middleware answers an unreadable resource 404 without a reason, a handler a missing group 404 with one",
		async () => {
			const { contextOf, admin } = await setup();
			const context = await contextOf(admin);

			expect(
				await answer(transport, assetFind(crypto.randomUUID()), context),
			).toEqual({
				status: 404,
				error: {
					defined: true,
					code: "NOT_FOUND",
					message: "Resource not found.",
					data: {},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
			logged.length = 0;
			expect(
				await answer(transport, groupFind(crypto.randomUUID()), context),
			).toEqual({
				status: 404,
				error: {
					defined: true,
					code: "NOT_FOUND",
					message: "Resource not found.",
					data: {
						reason: "GROUP_NOT_FOUND",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
		},
		TIMEOUT,
	);

	test(
		"an error's params and not-found entity reach the client",
		async () => {
			const { contextOf, admin } = await setup();
			const context = await contextOf(admin);
			const {
				data: { id: groupId },
			} = await run(
				procedures.group.create(
					{
						name: `Group ${crypto.randomUUID()}`,
						description: null,
					},
					{
						context,
					},
				),
			);
			const stranger = crypto.randomUUID();

			expect(
				await answer(
					transport,
					{
						rpc: "group/addMembers",
						openapi: {
							method: "POST",
							path: `/groups/${groupId}/members`,
						},
						input: {
							groupId,
							userIds: [
								stranger,
							],
						},
					},
					context,
				),
			).toEqual({
				status: 400,
				error: {
					defined: true,
					code: "BAD_REQUEST",
					message: "Bad request.",
					data: {
						reason: "GROUP_MEMBERS_INVALID",
						params: {
							userIds: [
								stranger,
							],
						},
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
			logged.length = 0;
			expect(
				await answer(transport, scriptedCall("conflictParams"), context),
			).toEqual({
				status: 409,
				error: {
					defined: true,
					code: "CONFLICT",
					message: "Conflict.",
					data: {
						reason: "BLOCK_USED_BY_LISTED_BOTS",
						params: {
							botNames: [
								"Helper",
							],
						},
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
			logged.length = 0;
			expect(
				await answer(transport, scriptedCall("notFoundEntity"), context),
			).toEqual({
				status: 404,
				error: {
					defined: true,
					code: "NOT_FOUND",
					message: "Resource not found.",
					data: {
						reason: "ASSET_NOT_FOUND",
						entity: "asset",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
		},
		TIMEOUT,
	);

	test(
		"a duplicate group name or organisation slug answers 409 ALREADY_EXISTS, a unique violation no handler translates a bare 500",
		async () => {
			const { contextOf, organizationId, admin } = await setup();
			const conflict = {
				status: 409,
				error: {
					defined: true,
					code: "CONFLICT",
					message: "Conflict.",
					data: {
						reason: "ALREADY_EXISTS",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			};
			const create = groupCreate(`Group ${crypto.randomUUID()}`);
			expect(
				(await answer(transport, create, await contextOf(admin))).status,
			).toBe(200);
			logged.length = 0;
			expect(await answer(transport, create, await contextOf(admin))).toEqual(
				conflict,
			);

			const { slug: takenSlug } = await organizationWith([
				"admin",
			]);
			logged.length = 0;
			expect(
				await answer(
					transport,
					{
						rpc: "organization/update",
						openapi: {
							method: "PUT",
							path: `/organizations/${organizationId}`,
						},
						input: {
							id: organizationId,
							slug: takenSlug,
						},
					},
					await contextOf(admin),
				),
			).toEqual(conflict);

			logged.length = 0;
			expect(
				await answer(
					transport,
					scriptedCall("uniqueViolation"),
					await contextOf(admin),
				),
			).toEqual(internalError);
		},
		TIMEOUT,
	);

	test(
		"reopening an invitation while the address has a pending one answers 409 ALREADY_EXISTS",
		async () => {
			const { contextOf, organizationId, admin } = await setup();
			const email = `${crypto.randomUUID()}@example.com`;
			const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
			const [rejected] = await run(
				Effect.flatMap(DB, (db) =>
					db
						.insert(dbSchema.invitation)
						.values([
							{
								organizationId,
								email,
								role: "member",
								status: "rejected",
								expiresAt,
							},
							{
								organizationId,
								email,
								role: "member",
								status: "pending",
								expiresAt,
							},
						])
						.returning(),
				),
			);
			if (!rejected) throw new Error("No invitation inserted");

			expect(
				await answer(
					transport,
					{
						rpc: "organizationInvitation/update",
						openapi: {
							method: "PUT",
							path: `/invitations/${rejected.id}`,
						},
						input: {
							id: rejected.id,
							status: "pending",
						},
					},
					await contextOf(admin),
				),
			).toEqual({
				status: 409,
				error: {
					defined: true,
					code: "CONFLICT",
					message: "Conflict.",
					data: {
						reason: "ALREADY_EXISTS",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
		},
		TIMEOUT,
	);

	test(
		"an invitation lookup that cannot reach SpiceDB answers 503, and a response to someone else's invitation 403 with what it checked",
		async () => {
			const { contextOf, organizationId, admin, member } = await setup();
			const [invitation] = await run(
				Effect.flatMap(DB, (db) =>
					db
						.insert(dbSchema.invitation)
						.values({
							organizationId,
							email: `${crypto.randomUUID()}@example.com`,
							role: "member",
							status: "pending",
							expiresAt: new Date(Date.now() + 60 * 60 * 1000),
						})
						.returning(),
				),
			);
			if (!invitation) throw new Error("No invitation inserted");

			expect(
				await answer(
					transport,
					{
						rpc: "organizationInvitation/find",
						openapi: {
							method: "GET",
							path: `/invitations/${invitation.id}`,
						},
						input: {
							id: invitation.id,
						},
					},
					await contextOf(admin, {
						services: spiceDbDown,
					}),
				),
			).toEqual({
				status: 503,
				error: {
					defined: true,
					code: "SERVICE_UNAVAILABLE",
					message: "Service unavailable.",
					data: {
						reason: "PERMISSIONS_UNAVAILABLE",
					},
				},
				logged: [
					"Error ORPC procedure failed",
				],
			});
			logged.length = 0;
			expect(
				await answer(
					transport,
					{
						rpc: "organizationInvitation/respond",
						openapi: {
							method: "POST",
							path: `/invitations/${invitation.id}/respond`,
						},
						input: {
							id: invitation.id,
							response: "reject",
						},
					},
					await contextOf(member),
				),
			).toEqual({
				status: 403,
				error: {
					defined: true,
					code: "FORBIDDEN",
					message: "Forbidden access.",
					data: {
						reason: "INVITATION_RESPONSE_FORBIDDEN",
						allowed: false,
						permission: "respond",
						entityType: "organizationInvitation",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
		},
		TIMEOUT,
	);

	test(
		"an unreachable SpiceDB answers 503 PERMISSIONS_UNAVAILABLE, logged as an error",
		async () => {
			const { contextOf, admin } = await setup();

			expect(
				await answer(
					transport,
					groupFind(crypto.randomUUID()),
					await contextOf(admin, {
						services: spiceDbDown,
					}),
				),
			).toEqual({
				status: 503,
				error: {
					defined: true,
					code: "SERVICE_UNAVAILABLE",
					message: "Service unavailable.",
					data: {
						reason: "PERMISSIONS_UNAVAILABLE",
					},
				},
				logged: [
					"Error ORPC procedure failed",
				],
			});
		},
		TIMEOUT,
	);

	test(
		"a quota denial answers 400 QUOTA_EXHAUSTED, a quota the server cannot read or write 503 QUOTA_CHECK_FAILED",
		async () => {
			const { contextOf, admin } = await setup();
			const context = await contextOf(admin);

			expect(
				await answer(transport, scriptedCall("quotaDenied"), context),
			).toEqual({
				status: 400,
				error: {
					defined: true,
					code: "BAD_REQUEST",
					message: "Bad request.",
					data: {
						reason: "QUOTA_EXHAUSTED",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
			for (const call of [
				scriptedCall("quotaUnavailable"),
				scriptedCall("quotaWriteFailed"),
			]) {
				logged.length = 0;
				expect(await answer(transport, call, context)).toEqual({
					status: 503,
					error: {
						defined: true,
						code: "SERVICE_UNAVAILABLE",
						message: "Service unavailable.",
						data: {
							reason: "QUOTA_CHECK_FAILED",
						},
					},
					logged: [
						"Error ORPC procedure failed",
					],
				});
			}
		},
		TIMEOUT,
	);

	test(
		"a token SpiceDB rejects, a defect in a middleware and one in a handler answer a bare 500",
		async () => {
			const { contextOf, admin } = await setup();

			expect(
				await answer(
					transport,
					groupFind(crypto.randomUUID()),
					await contextOf(admin, {
						zedToken: "not-a-zed-token",
					}),
				),
			).toEqual(internalError);
			logged.length = 0;
			expect(
				await answer(
					transport,
					groupFind(crypto.randomUUID()),
					await contextOf(admin, {
						services: databaseThrows,
					}),
				),
			).toEqual(internalError);
			logged.length = 0;
			expect(
				await answer(transport, scriptedCall("defect"), await contextOf(admin)),
			).toEqual(internalError);
		},
		TIMEOUT,
	);

	test(
		"rejected input answers 400 and rejected output 500, naming the fields",
		async () => {
			const { contextOf, admin } = await setup();
			const context = await contextOf(admin);

			expect(await answer(transport, groupFind("not-a-uuid"), context)).toEqual(
				{
					status: 400,
					error: {
						defined: false,
						code: "INPUT_VALIDATION_FAILED",
						message: "✖ Invalid UUID\n  → at id",
						data: {
							formErrors: [],
							fieldErrors: {
								id: [
									"Invalid UUID",
								],
							},
						},
					},
					logged: [
						"Info ORPC procedure failed",
					],
				},
			);
			logged.length = 0;
			expect(
				await answer(transport, scriptedCall("invalidOutput"), context),
			).toEqual({
				status: 500,
				error: {
					defined: false,
					code: "OUTPUT_VALIDATION_FAILED",
					message:
						"✖ Too big: expected string to have <=3 characters\n  → at name",
					data: {
						formErrors: [],
						fieldErrors: {
							name: [
								"Too big: expected string to have <=3 characters",
							],
						},
					},
				},
				logged: [
					"Error ORPC procedure failed",
				],
			});
		},
		TIMEOUT,
	);

	test(
		"instance and account handlers answer their domain errors with reason and data",
		async () => {
			const { contextOf, organizationId, member } = await setup();
			const operator = await instanceAdmin(organizationId);
			const context = await contextOf(operator);
			const missing = crypto.randomUUID();

			expect(
				await answer(
					transport,
					{
						rpc: "instance/user",
						openapi: {
							method: "GET",
							path: `/instance/users/${missing}`,
						},
						input: {
							id: missing,
						},
					},
					context,
				),
			).toEqual({
				status: 404,
				error: {
					defined: true,
					code: "NOT_FOUND",
					message: "Resource not found.",
					data: {
						reason: "USER_NOT_FOUND",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
			logged.length = 0;
			expect(
				await answer(
					transport,
					{
						rpc: "instance/addMember",
						openapi: {
							method: "POST",
							path: `/instance/organizations/${organizationId}/members`,
						},
						input: {
							organizationId,
							userId: member.user.id,
							role: "member",
						},
					},
					context,
				),
			).toEqual({
				status: 409,
				error: {
					defined: true,
					code: "CONFLICT",
					message: "Conflict.",
					data: {
						reason: "ALREADY_EXISTS",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
			logged.length = 0;
			expect(
				await answer(
					transport,
					{
						rpc: "user/ban",
						openapi: {
							method: "POST",
							path: "/users/actions/ban",
						},
						input: {
							userId: operator.user.id,
						},
					},
					context,
				),
			).toEqual({
				status: 400,
				error: {
					defined: true,
					code: "BAD_REQUEST",
					message: "Bad request.",
					data: {
						reason: "SELF_BAN_FORBIDDEN",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
			logged.length = 0;
			expect(
				await answer(
					transport,
					{
						rpc: "user/setActiveOrganization",
						openapi: {
							method: "POST",
							path: "/users/actions/set-active-organization",
						},
						input: {
							organizationId: crypto.randomUUID(),
						},
					},
					await contextOf(member),
				),
			).toEqual({
				status: 403,
				error: {
					defined: true,
					code: "FORBIDDEN",
					message: "Forbidden access.",
					data: {
						reason: "PERMISSION_DENIED",
						allowed: false,
						entityType: "organization",
						permission: "read",
					},
				},
				logged: [
					"Info ORPC procedure failed",
				],
			});
		},
		TIMEOUT,
	);

	test(
		"a request the client aborts is not logged",
		async () => {
			const { contextOf, admin } = await setup();
			const controller = new AbortController();
			hanging = Promise.withResolvers<void>();

			const answered = answer(
				transport,
				scriptedCall("hangs"),
				await contextOf(admin),
				controller.signal,
			);
			try {
				await Promise.race([
					hanging.promise,
					answered.then(() => {
						throw new Error("Answered before the handler started");
					}),
				]);
				controller.abort();

				expect((await answered).logged).toEqual([]);
			} finally {
				controller.abort();
			}
		},
		TIMEOUT,
	);
});

describe("a failed procedure in the Assistant's in-process client", () => {
	test(
		"carries the same error as over HTTP, and the Assistant reads its reason and the server's message",
		async () => {
			const { contextOf, admin, member, outsideOrganizations } = await setup();
			const read = async (call: Promise<unknown>) => {
				const error = await rejection(call);
				return {
					error: error instanceof ORPCError ? error.toJSON() : error,
					text: toolErrorText(error),
				};
			};

			expect(
				await read(
					run(
						procedures.user.me(
							{},
							{
								context: await contextOf(member, {
									signedIn: false,
								}),
							},
						),
					),
				),
			).toEqual({
				error: {
					defined: true,
					code: "UNAUTHORIZED",
					message: "Unauthorized access.",
					data: {
						reason: "AUTH_REQUIRED",
					},
				},
				text: "AUTH_REQUIRED: You must be logged in to access this resource.",
			});
			expect(
				await read(
					run(
						procedures.group.create(
							{
								name: "Team",
								description: null,
							},
							{
								context: await contextOf(member),
							},
						),
					),
				),
			).toEqual({
				error: {
					defined: true,
					code: "FORBIDDEN",
					message: "Forbidden access.",
					data: {
						reason: "PERMISSION_DENIED",
						allowed: false,
						permission: "manage_groups",
						entityType: "organization",
						zedToken: expect.any(String),
					},
				},
				text: 'PERMISSION_DENIED: You do not have the "manage_groups" permission on this organization.',
			});
			expect(
				await read(
					run(
						procedures.group.find(
							{
								id: crypto.randomUUID(),
							},
							{
								context: await contextOf(outsideOrganizations),
							},
						),
					),
				),
			).toEqual({
				error: {
					defined: true,
					code: "BAD_REQUEST",
					message: "Bad request.",
					data: {
						reason: "ACTIVE_ORGANIZATION_REQUIRED",
					},
				},
				text: "ACTIVE_ORGANIZATION_REQUIRED: An active organization must be selected to access this resource.",
			});
			expect(
				await read(
					run(
						procedures.asset.find(
							{
								id: crypto.randomUUID(),
							},
							{
								context: await contextOf(admin),
							},
						),
					),
				),
			).toEqual({
				error: {
					defined: true,
					code: "NOT_FOUND",
					message: "Resource not found.",
					data: {},
				},
				text: "NOT_FOUND: Resource not found",
			});
		},
		TIMEOUT,
	);

	test(
		"reads a duplicate group name, and an untranslated unique violation without the query",
		async () => {
			const { contextOf, admin } = await setup();
			const name = `Group ${crypto.randomUUID()}`;
			const createNamed = async () =>
				run(
					procedures.group.create(
						{
							name,
							description: null,
						},
						{
							context: await contextOf(admin),
						},
					),
				);
			await createNamed();
			const duplicate = await rejection(createNamed());

			expect(duplicate).toBeInstanceOf(ORPCError);
			expect(
				(duplicate as ORPCError<string, unknown>).toJSON(),
			).toEqual<unknown>({
				defined: true,
				code: "CONFLICT",
				message: "Conflict.",
				data: {
					reason: "ALREADY_EXISTS",
				},
			});
			expect(toolErrorText(duplicate)).toBe(
				"ALREADY_EXISTS: A group with this name already exists.",
			);

			const uncaught = await rejection(
				call(
					scriptedRouter.uniqueViolation,
					{},
					{
						context: await contextOf(admin),
					},
				),
			);
			expect(uncaught).toBeInstanceOf(SqlError.SqlError);
			expect(toolErrorText(uncaught)).toBe(
				"INTERNAL_SERVER_ERROR: The request failed on the server.",
			);
		},
		TIMEOUT,
	);

	test(
		"reads a server failure as generic text, keeps the defect as its cause and logs it once",
		async () => {
			const { contextOf, admin } = await setup();
			const find = async (context: ORPCContext) => {
				logged.length = 0;
				const error = await rejection(
					runAssistantTool(
						Effect.flatMap(Procedures, (procedures) =>
							procedures.group.find(
								{
									id: crypto.randomUUID(),
								},
								{
									context,
								},
							),
						),
						{
							context,
							abortSignal: undefined,
						},
					),
				);
				expect(error).toBeInstanceOf(AssistantToolError);
				expect((error as AssistantToolError).message).toBe(
					"INTERNAL_SERVER_ERROR: The request failed on the server.",
				);
				expect(logged).toEqual([
					"Error Assistant tool failed",
				]);
				// In process, the defect reaches the caller as it is.
				return (error as AssistantToolError).cause;
			};

			const rejectedToken = await find(
				await contextOf(admin, {
					zedToken: "not-a-zed-token",
				}),
			);
			expect(rejectedToken).toBeInstanceOf(SpiceDbError);
			expect(
				await find(
					await contextOf(admin, {
						services: databaseThrows,
					}),
				),
			).toBe(databaseDefect);
		},
		TIMEOUT,
	);
});

/** Services whose database cannot open a transaction. */
const transactionsFail = (services: Services) =>
	Context.add(
		services,
		DB,
		new Proxy(Context.get(services, DB), {
			get: (target, key, receiver) =>
				key === "transaction"
					? () =>
							Effect.fail(
								new SqlError.SqlError({
									reason: new SqlError.ConnectionError({
										message: "connection refused",
										cause: new Error("connection refused"),
									}),
								}),
							)
					: Reflect.get(target, key, receiver),
		}),
	);

/** Services whose SpiceDB answers every check but those about assets. */
const assetChecksUnreachable = (services: Services) => {
	const { spice } = Context.get(services, SpiceDbService);
	return Context.add(services, SpiceDbService, {
		spice: new Proxy(spice, {
			get: (target, key, receiver) =>
				key === "checkBulkPermissions"
					? (request: v1.CheckBulkPermissionsRequest) =>
							request.items.some(
								(item) => item.resource?.objectType === "asset",
							)
								? unreachable.checkBulkPermissions(request)
								: target.checkBulkPermissions(request)
					: Reflect.get(target, key, receiver),
		}),
	});
};

describe.each([
	"rpc",
	"openapi",
] as const)(
	"a failed model, quota, storage or AI procedure over %s",
	(transport) => {
		/** What a client receives for a domain error the server expected. */
		const expected = (
			status: number,
			code: string,
			message: string,
			data: object,
		) => ({
			status,
			error: {
				defined: true,
				code,
				message,
				data,
			},
			logged: [
				"Info ORPC procedure failed",
			],
		});

		test(
			"model and quota handlers answer their domain errors with reason and data",
			async () => {
				const { contextOf, admin } = await setup();
				const context = await contextOf(admin);
				const { data: provider } = await run(
					procedures.provider.create(
						{
							name: `Wire ${crypto.randomUUID()}`,
							description: "Created by the wire test.",
							kind: "openai-compatible",
							endpoint: "http://127.0.0.1:1/v1",
							apiKey: "wire-key",
							meteringMode: "tokens",
							enabled: true,
						},
						{
							context,
						},
					),
				);
				const model = {
					providerId: provider.id,
					providerModelId: "wire-model",
					name: "Wire model",
					description: "",
					isDeprecated: false,
					capabilities: [
						"text" as const,
					],
				};
				await run(
					procedures.model.create(model, {
						context,
					}),
				);
				const missing = crypto.randomUUID();

				expect(
					await answer(
						transport,
						{
							rpc: "model/create",
							openapi: {
								method: "POST",
								path: "/models",
							},
							input: model,
						},
						context,
					),
				).toEqual(
					expected(409, "CONFLICT", "Conflict.", {
						reason: "ALREADY_EXISTS",
					}),
				);
				logged.length = 0;
				expect(
					await answer(
						transport,
						{
							rpc: "model/discover",
							openapi: {
								method: "POST",
								path: `/models/${missing}/discover`,
							},
							input: {
								providerId: missing,
							},
						},
						context,
					),
				).toEqual(
					expected(404, "NOT_FOUND", "Resource not found.", {
						reason: "PROVIDER_NOT_FOUND",
					}),
				);
				logged.length = 0;
				expect(
					await answer(
						transport,
						{
							rpc: "quota/status",
							openapi: {
								method: "GET",
								path: `/quota/status?providerId=${provider.id}&modelId=${missing}`,
							},
							input: {
								providerId: provider.id,
								modelId: missing,
							},
						},
						context,
					),
				).toEqual(
					expected(404, "NOT_FOUND", "Resource not found.", {
						reason: "MODEL_NOT_FOUND",
					}),
				);
				logged.length = 0;
				expect(
					await answer(
						transport,
						{
							rpc: "quotaPool/create",
							openapi: {
								method: "POST",
								path: "/quota-pools",
							},
							input: {
								name: `Wire pool ${crypto.randomUUID()}`,
								providerId: missing,
								periodType: "monthly",
								budgetAmount: 10,
								groupIds: [
									crypto.randomUUID(),
								],
							},
						},
						context,
					),
				).toEqual(
					expected(400, "BAD_REQUEST", "Bad request.", {
						reason: "PROVIDER_NOT_FOUND",
					}),
				);
			},
			TIMEOUT,
		);

		test(
			"storage and AI turn handlers answer their domain errors with reason and data",
			async () => {
				const { contextOf, admin } = await setup();
				const context = await contextOf(admin);
				const { data: chat } = await run(
					procedures.assistant.create(
						{},
						{
							context,
						},
					),
				);
				const picture = {
					name: "me.webp",
					size: 1_024,
					type: "image/webp",
				};

				expect(
					await answer(
						transport,
						{
							rpc: "storage/createUploadUrls",
							openapi: {
								method: "POST",
								path: "/files/upload",
							},
							input: {
								route: "profileImage",
								files: [
									picture,
									picture,
								],
							},
						},
						context,
					),
				).toEqual(
					expected(400, "BAD_REQUEST", "Bad request.", {
						reason: "UPLOAD_TOO_MANY_FILES",
						params: {
							maxFiles: 1,
						},
					}),
				);
				logged.length = 0;
				expect(
					await answer(
						transport,
						{
							rpc: "ai/chat",
							openapi: {
								method: "POST",
								path: "/ai",
							},
							input: {
								chatId: chat.id,
								message: {
									id: crypto.randomUUID(),
									role: "user",
									parts: [
										{
											type: "text",
											text: "Hello",
										},
									],
								},
							},
						},
						await contextOf(admin, {
							zedToken: await run(headZedToken),
						}),
					),
				).toEqual(
					expected(400, "BAD_REQUEST", "Bad request.", {
						reason: "ASSISTANT_MODEL_NOT_CONFIGURED",
					}),
				);
			},
			TIMEOUT,
		);

		test(
			"a nested call's undeclared error reaches the client with its own code",
			async () => {
				const { contextOf, admin } = await setup();
				expect(
					await answer(
						transport,
						scriptedCall("nestedUndeclared"),
						await contextOf(admin),
					),
				).toEqual({
					status: 400,
					error: {
						defined: false,
						code: "INPUT_VALIDATION_FAILED",
						message: "✖ Invalid UUID\n  → at id",
						data: {
							formErrors: [],
							fieldErrors: {
								id: [
									"Invalid UUID",
								],
							},
						},
					},
					logged: [
						"Info ORPC procedure failed",
					],
				});
			},
			TIMEOUT,
		);

		test(
			"the AI handler answers a quota denial 400, the quota pool handler a quota it cannot write 503",
			async () => {
				const { contextOf, organizationId, admin } = await setup();
				const context = await contextOf(admin);
				const { data: provider } = await run(
					procedures.provider.create(
						{
							name: `Wire ${crypto.randomUUID()}`,
							description: "Created by the wire test.",
							kind: "openai-compatible",
							endpoint: "http://127.0.0.1:1/v1",
							apiKey: "wire-key",
							meteringMode: "tokens",
							enabled: true,
						},
						{
							context,
						},
					),
				);
				const { data: model } = await run(
					procedures.model.create(
						{
							providerId: provider.id,
							providerModelId: "wire-model",
							name: "Wire model",
							description: "",
							isDeprecated: false,
							capabilities: [
								"text",
								"tool-calling",
							],
						},
						{
							context,
						},
					),
				);
				// No quota pool covers the model.
				await run(
					Effect.gen(function* () {
						yield* (yield* DB)
							.update(dbSchema.organization)
							.set({
								assistantModelId: model.id,
							})
							.where(eq(dbSchema.organization.id, organizationId));
					}),
				);
				const { data: chat } = await run(
					procedures.assistant.create(
						{},
						{
							context,
						},
					),
				);

				expect(
					await answer(
						transport,
						{
							rpc: "ai/chat",
							openapi: {
								method: "POST",
								path: "/ai",
							},
							input: {
								chatId: chat.id,
								message: {
									id: crypto.randomUUID(),
									role: "user",
									parts: [
										{
											type: "text",
											text: "Hello",
										},
									],
								},
							},
						},
						await contextOf(admin, {
							zedToken: await run(headZedToken),
						}),
					),
				).toEqual(
					expected(400, "BAD_REQUEST", "Bad request.", {
						reason: "QUOTA_POOL_UNAVAILABLE",
					}),
				);
				logged.length = 0;
				expect(
					await answer(
						transport,
						{
							rpc: "quotaPool/create",
							openapi: {
								method: "POST",
								path: "/quota-pools",
							},
							input: {
								name: `Wire pool ${crypto.randomUUID()}`,
								providerId: provider.id,
								periodType: "monthly",
								budgetAmount: 10,
								groupIds: [
									crypto.randomUUID(),
								],
							},
						},
						await contextOf(admin, {
							services: transactionsFail,
						}),
					),
				).toEqual({
					status: 503,
					error: {
						defined: true,
						code: "SERVICE_UNAVAILABLE",
						message: "Service unavailable.",
						data: {
							reason: "QUOTA_CHECK_FAILED",
						},
					},
					logged: [
						"Error ORPC procedure failed",
					],
				});
			},
			TIMEOUT,
		);

		test(
			"a permission read in the AI handler answers 503 PERMISSIONS_UNAVAILABLE",
			async () => {
				const { contextOf, admin } = await setup();
				const { data: chat } = await run(
					procedures.assistant.create(
						{},
						{
							context: await contextOf(admin),
						},
					),
				);

				expect(
					await answer(
						transport,
						{
							rpc: "ai/keepUploads",
							openapi: {
								method: "PUT",
								path: "/ai/uploads",
							},
							input: {
								chatId: chat.id,
								messageId: crypto.randomUUID(),
								toolCallId: "call-1",
								assetIds: [
									crypto.randomUUID(),
								],
							},
						},
						await contextOf(admin, {
							zedToken: await run(headZedToken),
							services: assetChecksUnreachable,
						}),
					),
				).toEqual({
					status: 503,
					error: {
						defined: true,
						code: "SERVICE_UNAVAILABLE",
						message: "Service unavailable.",
						data: {
							reason: "PERMISSIONS_UNAVAILABLE",
						},
					},
					logged: [
						"Error ORPC procedure failed",
					],
				});
			},
			TIMEOUT,
		);
	},
);

describe("a failed chat, bot or activity handler", () => {
	/** An error a handler declared, as a client receives it. */
	const declaredAnswer = (
		status: number,
		code: string,
		message: string,
		data: Record<string, unknown>,
	) => ({
		status,
		error: {
			defined: true,
			code,
			message,
			data,
		},
		logged: [
			`${status < 500 ? "Info" : "Error"} ORPC procedure failed`,
		],
	});

	/** Services whose SpiceDB answers the organisation checks but cannot be reached for chats. */
	const chatChecksDown = (services: Services) => {
		const { spice } = Context.get(services, SpiceDbService);
		return Context.add(services, SpiceDbService, {
			spice: new Proxy(spice, {
				get: (target, key, receiver) =>
					key === "checkBulkPermissions"
						? (request: v1.CheckBulkPermissionsRequest) =>
								request.items.some(
									(item) => item.resource?.objectType === "chat",
								)
									? unreachable.checkBulkPermissions(request)
									: target.checkBulkPermissions(request)
						: Reflect.get(target, key, receiver),
			}),
		});
	};

	/** A new Assistant conversation of `actor`'s, and a context that reads it. */
	const conversationOf = async (
		contextOf: Awaited<ReturnType<typeof setup>>["contextOf"],
		actor: Actor,
	) => {
		const { data, meta } = await run(
			procedures.assistant.create(
				{},
				{
					context: await contextOf(actor),
				},
			),
		);
		return {
			conversation: data,
			context: await contextOf(actor, {
				zedToken: meta?.zedToken,
			}),
		};
	};

	describe.each([
		"rpc",
		"openapi",
	] as const)("over %s", (transport) => {
		test(
			"answers its domain errors with reason and data",
			async () => {
				const { contextOf, admin } = await setup();
				const { conversation, context } = await conversationOf(
					contextOf,
					admin,
				);
				const missing = crypto.randomUUID();

				expect(
					await answer(
						transport,
						{
							rpc: "chat/update",
							openapi: {
								method: "PUT",
								path: `/chats/${conversation.id}`,
							},
							input: {
								id: conversation.id,
								config: {
									temperature: 1,
								},
							},
						},
						context,
					),
				).toEqual(
					declaredAnswer(400, "BAD_REQUEST", "Bad request.", {
						reason: "ASSISTANT_CONVERSATION_IMMUTABLE",
					}),
				);
				logged.length = 0;
				expect(
					await answer(
						transport,
						{
							rpc: "chatMessage/find",
							openapi: {
								method: "GET",
								path: `/chats/${conversation.id}/messages/${missing}`,
							},
							input: {
								chatId: conversation.id,
								id: missing,
							},
						},
						context,
					),
				).toEqual(
					declaredAnswer(404, "NOT_FOUND", "Resource not found.", {
						reason: "CHAT_MESSAGE_NOT_FOUND",
					}),
				);
				logged.length = 0;
				expect(
					await answer(
						transport,
						{
							rpc: "chat/create",
							openapi: {
								method: "POST",
								path: "/chats",
							},
							input: {
								title: "Chat",
								botId: missing,
							},
						},
						context,
					),
				).toEqual(
					declaredAnswer(403, "FORBIDDEN", "Forbidden access.", {
						reason: "RESOURCE_NOT_USABLE_IN_ORGANIZATION",
						allowed: false,
					}),
				);
				logged.length = 0;
				expect(
					await answer(
						transport,
						{
							rpc: "activity/dismissRun",
							openapi: {
								method: "POST",
								path: `/activity/runs/${missing}/dismiss`,
							},
							input: {
								runId: missing,
							},
						},
						context,
					),
				).toEqual(
					declaredAnswer(404, "NOT_FOUND", "Resource not found.", {
						reason: "ACTIVITY_RUN_NOT_FOUND",
					}),
				);
				logged.length = 0;
				expect(
					await answer(
						transport,
						{
							rpc: "chat/list",
							openapi: {
								method: "GET",
								path: "/chats",
							},
							input: {},
						},
						await contextOf(admin, {
							zedToken: context.meta?.zedToken,
							services: chatChecksDown,
						}),
					),
				).toEqual(
					declaredAnswer(503, "SERVICE_UNAVAILABLE", "Service unavailable.", {
						reason: "PERMISSIONS_UNAVAILABLE",
					}),
				);
			},
			TIMEOUT,
		);
	});

	test(
		"reaches the Assistant with its reason and the server's message",
		async () => {
			const { contextOf, admin } = await setup();
			const { conversation, context } = await conversationOf(contextOf, admin);
			const read = async (call: Promise<unknown>) => {
				const error = await rejection(call);
				return {
					error: error instanceof ORPCError ? error.toJSON() : error,
					text: toolErrorText(error),
				};
			};
			const { data: draft, meta } = await run(
				procedures.bot.save(
					{
						name: `Bot ${crypto.randomUUID()}`,
						description: "Draft",
						status: "draft",
					},
					{
						context,
					},
				),
			);

			expect(
				await read(
					run(
						procedures.bot.publish(
							{
								id: draft.id,
							},
							{
								context: await contextOf(admin, {
									zedToken: meta?.zedToken,
								}),
							},
						),
					),
				),
			).toEqual({
				error: {
					defined: true,
					code: "BAD_REQUEST",
					message: "Bad request.",
					data: {
						reason: "BOT_BEHAVIOUR_BLOCK_REQUIRED",
					},
				},
				text: "BOT_BEHAVIOUR_BLOCK_REQUIRED: The bot needs a published behaviour.",
			});
			expect(
				await read(
					run(
						procedures.chat.branch(
							{
								chatId: conversation.id,
								messageId: crypto.randomUUID(),
							},
							{
								context,
							},
						),
					),
				),
			).toEqual({
				error: {
					defined: true,
					code: "BAD_REQUEST",
					message: "Bad request.",
					data: {
						reason: "ASSISTANT_CONVERSATION_IMMUTABLE",
					},
				},
				text: "ASSISTANT_CONVERSATION_IMMUTABLE: Assistant conversations can only be renamed or deleted",
			});
		},
		TIMEOUT,
	);
});

describe.each([
	"rpc",
	"openapi",
] as const)(
	"a failed resource, block, catalogue or library handler over %s",
	(transport) => {
		/** A draft behaviour of `actor`'s, and a context that sees it. */
		const blockOf = async (
			contextOf: Awaited<ReturnType<typeof setup>>["contextOf"],
			actor: Actor,
		) => {
			const { data, meta } = await run(
				procedures.block.create(
					{
						type: "behaviour",
						name: `Block ${crypto.randomUUID()}`,
						description: null,
						contentJson: null,
						status: "draft",
						config: {
							systemPrompt: "",
						},
					},
					{
						context: await contextOf(actor),
					},
				),
			);
			return {
				blockId: data.id,
				context: (options: Parameters<typeof contextOf>[1] = {}) =>
					contextOf(actor, {
						zedToken: meta?.zedToken,
						...options,
					}),
			};
		};

		/** Services whose SpiceDB answers about organisations only. */
		const contentChecksDown = (services: Services) => {
			const { spice } = Context.get(services, SpiceDbService);
			const aboutContent = (request: {
				resource?: {
					objectType: string;
				};
				resourceObjectType?: string;
				items?: {
					resource?: {
						objectType: string;
					};
				}[];
			}) =>
				[
					request.resource?.objectType,
					request.resourceObjectType,
					...(request.items ?? []).map((item) => item.resource?.objectType),
				].some((type) => type !== undefined && type !== "organization");
			return Context.add(services, SpiceDbService, {
				spice: new Proxy(spice, {
					get: (target, key, receiver) => {
						const method = Reflect.get(target, key, receiver);
						const down = Reflect.get(unreachable, key);
						return typeof method === "function" && typeof down === "function"
							? (request: Parameters<typeof aboutContent>[0]) =>
									aboutContent(request)
										? down.call(unreachable, request)
										: method.call(target, request)
							: method;
					},
				}),
			});
		};

		test(
			"a grant naming a principal twice answers 409 ALREADY_EXISTS, and tells the Assistant why",
			async () => {
				const { contextOf, admin, member } = await setup();
				const { blockId, context } = await blockOf(contextOf, admin);
				const principal = {
					principalType: "user" as const,
					principalId: member.user.id,
				};

				expect(
					await answer(
						transport,
						{
							rpc: "resource/grant",
							openapi: {
								method: "POST",
								path: `/resources/block/${blockId}/grants`,
							},
							input: {
								resourceType: "block",
								resourceId: blockId,
								principals: [
									principal,
									principal,
								],
								role: "viewer",
							},
						},
						await context(),
					),
				).toEqual({
					status: 409,
					error: {
						defined: true,
						code: "CONFLICT",
						message: "Conflict.",
						data: {
							reason: "ALREADY_EXISTS",
						},
					},
					logged: [
						"Info ORPC procedure failed",
					],
				});
				expect(
					toolErrorText(
						await rejection(
							run(
								procedures.resource.grant(
									{
										resourceType: "block",
										resourceId: blockId,
										principals: [
											principal,
											principal,
										],
										role: "viewer",
									},
									{
										context: await context(),
									},
								),
							),
						),
					),
				).toBe("ALREADY_EXISTS: The grant names a principal twice.");
			},
			TIMEOUT,
		);

		test(
			"adding an unlisted block from the catalogue answers 400, and preparing an asset the block does not link 404",
			async () => {
				const { contextOf, admin } = await setup();
				const { blockId, context } = await blockOf(contextOf, admin);

				expect(
					await answer(
						transport,
						{
							rpc: "catalogue/add",
							openapi: {
								method: "POST",
								path: "/catalogue/add",
							},
							input: {
								entry: {
									resourceType: "block",
									resourceId: blockId,
								},
							},
						},
						await context(),
					),
				).toEqual({
					status: 400,
					error: {
						defined: true,
						code: "BAD_REQUEST",
						message: "Bad request.",
						data: {
							reason: "RESOURCE_NOT_LISTED",
						},
					},
					logged: [
						"Info ORPC procedure failed",
					],
				});
				logged.length = 0;
				const assetId = crypto.randomUUID();
				expect(
					await answer(
						transport,
						{
							rpc: "block/prepareAssetAgain",
							openapi: {
								method: "POST",
								path: `/blocks/${blockId}/assets/${assetId}/prepare-again`,
							},
							input: {
								blockId,
								assetId,
							},
						},
						await context(),
					),
				).toEqual({
					status: 404,
					error: {
						defined: true,
						code: "NOT_FOUND",
						message: "Resource not found.",
						data: {
							reason: "ASSET_NOT_ATTACHED",
						},
					},
					logged: [
						"Info ORPC procedure failed",
					],
				});
			},
			TIMEOUT,
		);

		test(
			"library counts and the asset list whose content checks cannot reach SpiceDB answer 503 PERMISSIONS_UNAVAILABLE",
			async () => {
				const { contextOf, organizationId, admin } = await setup();
				const { context } = await blockOf(contextOf, admin);
				const unavailable = {
					status: 503,
					error: {
						defined: true,
						code: "SERVICE_UNAVAILABLE",
						message: "Service unavailable.",
						data: {
							reason: "PERMISSIONS_UNAVAILABLE",
						},
					},
					logged: [
						"Error ORPC procedure failed",
					],
				};

				expect(
					await answer(
						transport,
						{
							rpc: "library/counts",
							openapi: {
								method: "POST",
								path: "/library/counts",
							},
							input: {},
						},
						await context({
							services: contentChecksDown,
						}),
					),
				).toEqual(unavailable);
				logged.length = 0;
				const { zedToken } = await createAsset(admin, organizationId);
				expect(
					await answer(
						transport,
						{
							rpc: "asset/list",
							openapi: {
								method: "POST",
								path: "/assets/list",
							},
							input: {},
						},
						await contextOf(admin, {
							zedToken,
							services: contentChecksDown,
						}),
					),
				).toEqual(unavailable);
			},
			TIMEOUT,
		);
	},
);
