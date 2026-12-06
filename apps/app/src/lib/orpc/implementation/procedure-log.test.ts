import { beforeEach, describe, expect, test } from "bun:test";
import { ORPCError } from "@orpc/server";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as AppErrors from "@/lib/effect/utils/errors";
import { logProcedureError } from "./procedure-log";

const forbidden = () =>
	new AppErrors.ForbiddenError({
		reason: "PERMISSION_DENIED",
		data: {
			permission: "read",
			entityType: "organization",
		},
	});

describe("logProcedureError", () => {
	const logged: string[] = [];
	const logger = Logger.make(({ logLevel, message }) => {
		logged.push(`${logLevel} ${(message as unknown[]).join(" ")}`);
	});
	const log = (error: unknown) =>
		Effect.runSync(logProcedureError(error).pipe(Effect.withLogger(logger)));

	beforeEach(() => {
		logged.length = 0;
	});

	test("a client error is logged at info", () => {
		log(
			new ORPCError("FORBIDDEN", {
				cause: forbidden(),
			}),
		);

		expect(logged).toEqual([
			"Info ORPC procedure failed",
		]);
	});

	test("an internal error is logged at error", () => {
		log(
			new ORPCError("INTERNAL_SERVER_ERROR", {
				cause: new Error("boom"),
			}),
		);

		expect(logged).toEqual([
			"Error ORPC procedure failed",
		]);
	});

	test("a client abort is not logged", () => {
		log(new DOMException("The connection was closed.", "AbortError"));

		expect(logged).toEqual([]);
	});
});
