import "@orpc/effect/extensions/effect";

import { beforeEach, describe, expect, test } from "bun:test";
import { base } from "@orcai/contracts";
import {
	createRouterClient,
	implement,
	ORPCError,
	onError,
} from "@orpc/server";
import { isAbortError } from "@orpc/shared";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { z } from "zod/v4";
import { defectsAsInternalErrors, logFailedProcedure } from "./interceptors";
import type { AppEffectContext } from "./os";

const contract = {
	defect: base.input(z.object({})),
	declared: base.input(z.object({})),
	hangs: base.input(z.object({})),
};

const implementer = implement(contract).$context<AppEffectContext>();

let started = Promise.withResolvers<void>();

const router = {
	defect: implementer.defect.effect(function* () {
		return yield* Effect.die(new Error("secret internal detail"));
	}),
	declared: implementer.declared.effect(function* ({ errors }) {
		return yield* Effect.fail(
			errors.NOT_FOUND({
				data: {
					reason: "ASSET_NOT_FOUND",
				},
			}),
		);
	}),
	hangs: implementer.hangs.effect(function* () {
		started.resolve();
		return yield* Effect.never;
	}),
};

const logged: string[] = [];
const logger = Logger.make(({ logLevel, message }) => {
	logged.push(`${logLevel} ${(message as unknown[]).join(" ")}`);
});

/** The server-side client as the SSR one is built. */
const client = createRouterClient(router, {
	context: {
		"effect/context": Context.add(
			Context.empty(),
			Logger.CurrentLoggers,
			new Set([
				logger,
			]),
		) as AppEffectContext["effect/context"],
	},
	interceptors: [
		defectsAsInternalErrors,
		onError(logFailedProcedure),
	],
});

const rejection = (call: Promise<unknown>) =>
	call.then(
		() => {
			throw new Error("Expected a rejection");
		},
		(error: unknown) => error,
	);

describe("the server-side client", () => {
	beforeEach(() => {
		logged.length = 0;
		started = Promise.withResolvers<void>();
	});

	test("hands a defect over as INTERNAL_SERVER_ERROR and logs it once", async () => {
		const error = await rejection(client.defect({}));

		expect(error).toBeInstanceOf(ORPCError);
		// Reconciled against the declared INTERNAL_SERVER_ERROR.
		expect((error as ORPCError<string, unknown>).toJSON()).toEqual<unknown>({
			defined: true,
			code: "INTERNAL_SERVER_ERROR",
			message: "Internal Server Error",
		});
		expect((error as Error).cause).toEqual(new Error("secret internal detail"));
		expect(logged).toEqual([
			"Error ORPC procedure failed",
		]);
	});

	test("hands a declared error over as it is", async () => {
		const error = await rejection(client.declared({}));

		expect((error as ORPCError<string, unknown>).toJSON()).toEqual<unknown>({
			defined: true,
			code: "NOT_FOUND",
			message: "Resource not found.",
			data: {
				reason: "ASSET_NOT_FOUND",
			},
		});
		expect(logged).toEqual([
			"Info ORPC procedure failed",
		]);
	});

	test("hands an abort over as an abort and does not log it", async () => {
		const controller = new AbortController();
		const call = rejection(
			client.hangs(
				{},
				{
					signal: controller.signal,
				},
			),
		);
		await started.promise;
		controller.abort();

		const error = await call;
		expect(isAbortError(error)).toBe(true);
		expect(error).not.toBeInstanceOf(ORPCError);
		expect(logged).toEqual([]);
	});
});
