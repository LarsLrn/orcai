import "@orpc/effect/extensions/effect";

import { beforeEach, describe, expect, test } from "bun:test";
import { base } from "@orcai/contracts";
import { middlewareGen } from "@orpc/effect";
import { call, implement, ORPCError } from "@orpc/server";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import { z } from "zod/v4";
import { effectWrap } from "./effect-wrap";
import type { AppEffectContext } from "./os";

const contract = {
	failsThenDies: base.input(z.object({})),
	failsBesideDefect: base.input(z.object({})),
	diesThenFails: base.input(z.object({})),
	fails: base.input(z.object({})),
};

const implementer = implement(contract).$context<AppEffectContext>();

const passThrough = implementer.middleware(
	middlewareGen(function* ({ next }) {
		return yield* next();
	}),
);

const router = {
	// A declared failure whose cleanup then dies, as a failed ROLLBACK does.
	failsThenDies: implementer.failsThenDies.use(passThrough).effect(function* ({
		errors,
	}) {
		return yield* Effect.fail(
			errors.NOT_FOUND({
				data: {
					reason: "ASSET_NOT_FOUND",
				},
			}),
		).pipe(Effect.ensuring(Effect.die(new Error("rollback failed"))));
	}),
	failsBesideDefect: implementer.failsBesideDefect
		.use(passThrough)
		.effect(function* ({ errors }) {
			return yield* Effect.failCause(
				Cause.combine(
					Cause.fail(
						errors.NOT_FOUND({
							data: {
								reason: "ASSET_NOT_FOUND",
							},
						}),
					),
					Cause.die(new Error("rollback failed")),
				),
			);
		}),
	diesThenFails: implementer.diesThenFails.use(passThrough).effect(function* ({
		errors,
	}) {
		return yield* Effect.die(new Error("connection lost")).pipe(
			Effect.ensuring(
				Effect.die(
					errors.NOT_FOUND({
						data: {
							reason: "ASSET_NOT_FOUND",
						},
					}),
				),
			),
		);
	}),
	fails: implementer.fails.use(passThrough).effect(function* ({ errors }) {
		return yield* Effect.fail(
			errors.NOT_FOUND({
				data: {
					reason: "ASSET_NOT_FOUND",
				},
			}),
		);
	}),
};

const logged: {
	message: string;
	annotations: Record<string, unknown>;
}[] = [];
const logger = Logger.make(({ logLevel, message, fiber }) => {
	logged.push({
		message: `${logLevel} ${(message as unknown[]).join(" ")}`,
		annotations: fiber.getRef(References.CurrentLogAnnotations),
	});
});

const context = {
	"effect/context": Context.add(
		Context.empty(),
		Logger.CurrentLoggers,
		new Set([
			logger,
		]),
	) as AppEffectContext["effect/context"],
	"effect/wrap": effectWrap,
};

const rejection = (procedure: keyof typeof router) =>
	call(
		router[procedure],
		{},
		{
			context,
		},
	).then(
		() => {
			throw new Error("Expected a rejection");
		},
		(error: unknown) => error,
	);

describe("effectWrap", () => {
	beforeEach(() => {
		logged.length = 0;
	});

	test.each([
		"failsThenDies",
		"failsBesideDefect",
	] as const)(
		"reports the defect behind a declared failure once, which oRPC answers with the failure (%s)",
		async (procedure) => {
			const error = await rejection(procedure);

			expect(error).toBeInstanceOf(ORPCError);
			expect((error as ORPCError<string, unknown>).code).toBe("NOT_FOUND");
			expect(logged.map(({ message }) => message)).toEqual([
				"Error ORPC procedure defect",
			]);
			expect(String(logged[0]?.annotations["error.cause"])).toContain(
				"rollback failed",
			);
		},
	);

	test("leaves the answer unchanged when the report's logger throws", async () => {
		const error = await call(
			router.failsThenDies,
			{},
			{
				context: {
					...context,
					"effect/context": Context.add(
						Context.empty(),
						Logger.CurrentLoggers,
						new Set([
							Logger.make(() => {
								throw new Error("logger broke");
							}),
						]),
					) as AppEffectContext["effect/context"],
				},
			},
		).then(
			() => {
				throw new Error("Expected a rejection");
			},
			(error: unknown) => error,
		);

		expect(error).toBeInstanceOf(ORPCError);
		expect((error as ORPCError<string, unknown>).code).toBe("NOT_FOUND");
	});

	test("leaves a defect oRPC answers with to the procedure log", async () => {
		expect(await rejection("diesThenFails")).toEqual(
			new Error("connection lost"),
		);
		expect(logged).toEqual([]);
	});

	test("leaves a declared failure alone", async () => {
		const error = await rejection("fails");

		expect((error as ORPCError<string, unknown>).code).toBe("NOT_FOUND");
		expect(logged).toEqual([]);
	});
});
