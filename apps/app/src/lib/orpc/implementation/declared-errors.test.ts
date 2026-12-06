import { describe, expect, test } from "bun:test";
import { base } from "@orcai/contracts";
import {
	QuotaDeniedError,
	QuotaUnavailableError,
	QuotaWriteFailedError,
} from "@orcai/quota";
import { createORPCErrorConstructorMap } from "@orpc/contract";
import { middlewareGen, type WithEffectContext } from "@orpc/effect";
import { call, implement, ORPCError } from "@orpc/server";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Struct from "effect/Struct";
import { z } from "zod/v4";
import * as AppErrors from "@/lib/effect/utils/errors";
import { declaredErrors } from "./declared-errors";

const contract = {
	guarded: base.input(z.object({})),
};

const implementer = implement(contract).$context<WithEffectContext<never>>();

/** A procedure behind a middleware that runs `check`, declaring its refusals. */
const guardedBy = (
	check: Effect.Effect<
		void,
		AppErrors.ForbiddenError | AppErrors.NotFoundError | Error
	>,
) =>
	implementer.guarded
		.use(
			implementer.middleware(
				middlewareGen(function* (opts) {
					yield* check.pipe(
						Effect.catchTags(
							Struct.pick(declaredErrors(opts.errors), [
								"ForbiddenError",
								"NotFoundError",
							]),
							Effect.die,
						),
					);
					return yield* opts.next();
				}),
			),
		)
		.handler(() => "allowed");

/** How the middleware's effect exited, and what the caller received. */
const outcomeOf = async (procedure: ReturnType<typeof guardedBy>) => {
	const exits: Exit.Exit<unknown, unknown>[] = [];
	const rejection = await call(
		procedure,
		{},
		{
			context: {
				"effect/context": Context.empty(),
				"effect/wrap": (effect) =>
					effect.pipe(
						Effect.onExit((exit) =>
							Effect.sync(() => {
								exits.push(exit);
							}),
						),
					),
			},
		},
	).then(
		() => {
			throw new Error("Expected a rejection");
		},
		(error: unknown) => error,
	);
	const [exit] = exits;
	if (exit === undefined || Exit.isSuccess(exit)) {
		throw new Error("Expected the middleware to fail");
	}
	return {
		cause: exit.cause,
		rejection,
	};
};

describe("declaredErrors in a middleware", () => {
	test("a picked domain error fails as the declared error, keeping it as the cause", async () => {
		const forbidden = new AppErrors.ForbiddenError({
			reason: "PERMISSION_DENIED",
			message: 'You do not have the "edit" permission on this bot.',
			data: {
				permission: "edit",
				entityType: "bot",
			},
		});

		const { cause, rejection } = await outcomeOf(
			guardedBy(Effect.fail(forbidden)),
		);

		expect(Cause.hasDies(cause)).toBe(false);
		expect(Option.getOrUndefined(Cause.findErrorOption(cause))).toMatchObject({
			code: "FORBIDDEN",
			cause: forbidden,
		});
		expect(rejection).toBeInstanceOf(ORPCError);
		expect((rejection as ORPCError<string, unknown>).toJSON()).toEqual({
			defined: true,
			code: "FORBIDDEN",
			message: "Forbidden access.",
			data: {
				reason: "PERMISSION_DENIED",
				allowed: false,
				permission: "edit",
				entityType: "bot",
			},
		});
		expect((rejection as ORPCError<string, unknown>).cause).toBe(forbidden);
	});

	test("any other failure dies as itself", async () => {
		const failure = new Error("connection reset");

		const { cause, rejection } = await outcomeOf(
			guardedBy(Effect.fail(failure)),
		);

		expect(Cause.hasFails(cause)).toBe(false);
		expect(Cause.squash(cause)).toBe(failure);
		expect(rejection).toBe(failure);
	});
});

describe("declaredErrors", () => {
	const declared = declaredErrors(
		createORPCErrorConstructorMap(base["~orpc"].errorMap),
	);
	const failure = new Error("connection refused");

	test.each([
		[
			"NotFoundError",
			declared.NotFoundError(
				new AppErrors.NotFoundError({
					reason: "ASSET_NOT_FOUND",
					entity: "asset",
				}),
			),
			"NOT_FOUND",
			{
				reason: "ASSET_NOT_FOUND",
				entity: "asset",
			},
		],
		[
			"UnauthorizedError",
			declared.UnauthorizedError(
				new AppErrors.UnauthorizedError({
					reason: "AUTH_REQUIRED",
				}),
			),
			"UNAUTHORIZED",
			{
				reason: "AUTH_REQUIRED",
			},
		],
		[
			"BadRequestError",
			declared.BadRequestError(
				new AppErrors.BadRequestError({
					reason: "GROUP_MEMBERS_INVALID",
					params: {
						userIds: [
							"someone",
						],
					},
					message: "Not members",
				}),
			),
			"BAD_REQUEST",
			{
				reason: "GROUP_MEMBERS_INVALID",
				params: {
					userIds: [
						"someone",
					],
				},
			},
		],
		[
			"ConflictError",
			declared.ConflictError(
				new AppErrors.ConflictError({
					reason: "BLOCK_USED_BY_LISTED_BOTS",
					params: {
						botNames: [
							"Helper",
						],
					},
				}),
			),
			"CONFLICT",
			{
				reason: "BLOCK_USED_BY_LISTED_BOTS",
				params: {
					botNames: [
						"Helper",
					],
				},
			},
		],
		[
			"UnavailableError",
			declared.UnavailableError(
				new AppErrors.UnavailableError({
					reason: "ACCESS_PENDING",
					message: "Not yet in SpiceDB",
				}),
			),
			"SERVICE_UNAVAILABLE",
			{
				reason: "ACCESS_PENDING",
			},
		],
		[
			"UnavailableError with params",
			declared.UnavailableError(
				new AppErrors.UnavailableError({
					reason: "UPLOAD_TOO_MANY_FILES",
					params: {
						maxFiles: 3,
					},
					message: "Too many files",
				}),
			),
			"SERVICE_UNAVAILABLE",
			{
				reason: "UPLOAD_TOO_MANY_FILES",
				params: {
					maxFiles: 3,
				},
			},
		],
		[
			"QuotaDeniedError",
			declared.QuotaDeniedError(
				new QuotaDeniedError({
					reason: "QUOTA_EXHAUSTED",
					message: "The pool is used up.",
				}),
			),
			"BAD_REQUEST",
			{
				reason: "QUOTA_EXHAUSTED",
			},
		],
		[
			"QuotaUnavailableError",
			declared.QuotaUnavailableError(
				new QuotaUnavailableError({
					message: "The ledger could not be read.",
					cause: failure,
				}),
			),
			"SERVICE_UNAVAILABLE",
			{
				reason: "QUOTA_CHECK_FAILED",
			},
		],
		[
			"QuotaWriteFailedError",
			declared.QuotaWriteFailedError(
				new QuotaWriteFailedError({
					message: "The ledger could not be written.",
					cause: failure,
				}),
			),
			"SERVICE_UNAVAILABLE",
			{
				reason: "QUOTA_CHECK_FAILED",
			},
		],
	] as const)(
		"answers a %s as %s with its reason",
		async (_tag, failed: Effect.Effect<
			never,
			ORPCError<string, unknown>
		>, code, data) => {
			const error = await Effect.runPromise(Effect.flip(failed));

			expect({
				defined: error.defined,
				code: error.code,
				data: JSON.parse(JSON.stringify(error.data)),
			}).toEqual({
				defined: true,
				code,
				data,
			});
		},
	);
});
