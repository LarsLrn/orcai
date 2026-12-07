import { describe, expect, test } from "bun:test";
import { base } from "@orcai/contracts";
import {
	QuotaDeniedError,
	QuotaUnavailableError,
	QuotaWriteFailedError,
} from "@orcai/quota";
import { SpiceDbError } from "@orcai/spice-db";
import { createORPCErrorConstructorMap } from "@orpc/contract";
import { handlerGen, type WithEffectContext } from "@orpc/effect";
import { call, implement, ORPCError } from "@orpc/server";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { z } from "zod/v4";
import * as AppErrors from "@/lib/effect/utils/errors";
import { declared } from "./declared";

const contract = {
	probe: base.input(z.object({})),
};

/** What a procedure whose handler yields `failure` through `declared` rejects with. */
const rejectionOf = (failure: unknown) =>
	call(
		implement(contract)
			.$context<WithEffectContext<never>>()
			.probe.handler(
				handlerGen(function* () {
					return yield* Effect.fail(failure).pipe(declared);
				}),
			),
		{},
		{
			context: {
				"effect/context": Context.empty(),
			},
		},
	).then(
		() => {
			throw new Error("Expected a rejection");
		},
		(error: unknown) => error,
	);

/** The oRPC error that procedure rejects with. */
const orpcRejectionOf = async (failure: unknown) => {
	const rejection = await rejectionOf(failure);
	if (!(rejection instanceof ORPCError)) {
		throw new Error("Expected an oRPC error", {
			cause: rejection,
		});
	}
	return rejection;
};

/** The cause `declared` turns `failure` into. */
const causeOf = async (failure: unknown) => {
	const exit = await Effect.runPromiseExit(Effect.fail(failure).pipe(declared));
	if (Exit.isSuccess(exit)) throw new Error("Expected a failure");
	return exit.cause;
};

const unreachable = new SpiceDbError({
	operation: "query",
	cause: {
		code: 14,
	},
});
const ledgerDown = new QuotaUnavailableError({
	message: "The ledger could not be read.",
	cause: new Error("connection refused"),
});
const ledgerWriteFailed = new QuotaWriteFailedError({
	message: "The ledger could not be written.",
	cause: new Error("connection refused"),
});

describe("declared", () => {
	test.each([
		{
			failure: new AppErrors.NotFoundError({
				reason: "GROUP_NOT_FOUND",
				entity: "group",
				message: "Group not found",
			}),
			json: {
				code: "NOT_FOUND",
				message: "Resource not found.",
				data: {
					reason: "GROUP_NOT_FOUND",
					entity: "group",
				},
			},
		},
		{
			failure: new AppErrors.UnauthorizedError({
				reason: "AUTH_REQUIRED",
			}),
			json: {
				code: "UNAUTHORIZED",
				message: "Unauthorized access.",
				data: {
					reason: "AUTH_REQUIRED",
				},
			},
		},
		{
			failure: new AppErrors.ForbiddenError({
				reason: "PERMISSION_DENIED",
				message: 'You do not have the "edit" permission on this bot.',
				data: {
					permission: "edit",
					entityType: "bot",
				},
			}),
			json: {
				code: "FORBIDDEN",
				message: "Forbidden access.",
				data: {
					reason: "PERMISSION_DENIED",
					allowed: false,
					permission: "edit",
					entityType: "bot",
				},
			},
		},
		{
			failure: new AppErrors.BadRequestError({
				reason: "GROUP_MEMBERS_INVALID",
				params: {
					userIds: [
						"someone",
					],
				},
				message: "Not members",
			}),
			json: {
				code: "BAD_REQUEST",
				message: "Bad request.",
				data: {
					reason: "GROUP_MEMBERS_INVALID",
					params: {
						userIds: [
							"someone",
						],
					},
				},
			},
		},
		{
			failure: new AppErrors.ConflictError({
				reason: "ALREADY_EXISTS",
				message: "A group with this name already exists.",
			}),
			json: {
				code: "CONFLICT",
				message: "Conflict.",
				data: {
					reason: "ALREADY_EXISTS",
				},
			},
		},
		{
			failure: new AppErrors.UnavailableError({
				reason: "UPLOAD_TOO_MANY_FILES",
				params: {
					maxFiles: 3,
				},
				message: "Too many files",
			}),
			json: {
				code: "SERVICE_UNAVAILABLE",
				message: "Service unavailable.",
				data: {
					reason: "UPLOAD_TOO_MANY_FILES",
					params: {
						maxFiles: 3,
					},
				},
			},
		},
		{
			failure: new QuotaDeniedError({
				reason: "QUOTA_EXHAUSTED",
				message: "The pool is used up.",
			}),
			json: {
				code: "BAD_REQUEST",
				message: "Bad request.",
				data: {
					reason: "QUOTA_EXHAUSTED",
				},
			},
		},
		{
			failure: ledgerDown,
			json: {
				code: "SERVICE_UNAVAILABLE",
				message: "Service unavailable.",
				data: {
					reason: "QUOTA_CHECK_FAILED",
				},
			},
		},
		{
			failure: ledgerWriteFailed,
			json: {
				code: "SERVICE_UNAVAILABLE",
				message: "Service unavailable.",
				data: {
					reason: "QUOTA_CHECK_FAILED",
				},
			},
		},
	])(
		"answers a $failure._tag as $json.code, keeping it as the cause",
		async ({ failure, json }) => {
			const error = await orpcRejectionOf(failure);

			expect(error.toJSON()).toEqual({
				defined: true,
				...json,
			});
			expect(error.cause).toBe(failure);
		},
	);

	test("answers an unreachable SpiceDB as 503 PERMISSIONS_UNAVAILABLE, with a retry hint as the cause", async () => {
		const error = await orpcRejectionOf(unreachable);

		expect(error.toJSON()).toEqual({
			defined: true,
			code: "SERVICE_UNAVAILABLE",
			message: "Service unavailable.",
			data: {
				reason: "PERMISSIONS_UNAVAILABLE",
			},
		});
		expect(error.cause).toBeInstanceOf(AppErrors.UnavailableError);
		expect(error.cause).toMatchObject({
			message: "Permissions could not be checked right now. Try again shortly.",
			cause: unreachable,
		});
	});

	test("lets a nested procedure's declared error through unchanged", async () => {
		const nested = createORPCErrorConstructorMap(
			base["~orpc"].errorMap,
		).NOT_FOUND({
			data: {
				reason: "CHAT_NOT_FOUND",
			},
		});

		const cause = await causeOf(nested);

		expect(Cause.hasDies(cause)).toBe(false);
		expect(Cause.squash(cause)).toBe(nested);
	});

	test("keeps its own answer when piped again", async () => {
		const notFound = new AppErrors.NotFoundError({
			reason: "GROUP_NOT_FOUND",
			message: "Group not found",
		});

		const exit = await Effect.runPromiseExit(
			Effect.fail(notFound).pipe(declared, declared),
		);

		if (Exit.isSuccess(exit)) throw new Error("Expected a failure");
		expect(Cause.hasDies(exit.cause)).toBe(false);
		expect(Cause.squash(exit.cause)).toMatchObject({
			code: "NOT_FOUND",
			cause: notFound,
		});
	});

	test.each([
		[
			"a rejected SpiceDB call",
			new SpiceDbError({
				operation: "query",
				cause: {
					code: 3,
				},
			}),
		],
		[
			"an infrastructure failure",
			new Error("connection reset"),
		],
		[
			"a nested procedure's undeclared error",
			new ORPCError("TOO_MANY_REQUESTS"),
		],
	])("lets %s die as itself", async (_label, failure) => {
		const cause = await causeOf(failure);

		expect(Cause.hasFails(cause)).toBe(false);
		expect(Cause.squash(cause)).toBe(failure);
	});

	test("dies when the domain error's reason breaks the declared data", async () => {
		const outsideTheEnum = new AppErrors.BadRequestError({
			reason: "NOT_A_REASON" as never,
			message: "No such reason",
		});

		const cause = await causeOf(outsideTheEnum);
		const rejection = await rejectionOf(outsideTheEnum);

		expect(Cause.hasFails(cause)).toBe(false);
		expect(rejection).not.toBeInstanceOf(ORPCError);
	});
});
