import { beforeEach, describe, expect, test } from "bun:test";
import { ORPCError } from "@orpc/server";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import { SqlError } from "effect/sql";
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
	let annotations: Record<string, unknown> = {};
	const logger = Logger.make(({ logLevel, message, fiber }) => {
		logged.push(`${logLevel} ${(message as unknown[]).join(" ")}`);
		annotations = fiber.getRef(References.CurrentLogAnnotations);
	});
	const log = (error: unknown) =>
		Effect.runSync(logProcedureError(error).pipe(Effect.withLogger(logger)));

	beforeEach(() => {
		logged.length = 0;
		annotations = {};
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

	test("a defect is logged at error with its cause", () => {
		log(new Error("boom"));

		expect(logged).toEqual([
			"Error ORPC procedure failed",
		]);
		expect(annotations).toMatchObject({
			"orpc.error.code": "INTERNAL_SERVER_ERROR",
			"error.cause": expect.stringContaining("Error: boom"),
		});
	});

	test("a conflict standing in for a unique violation keeps its database diagnostics, not the query", () => {
		const statement = 'insert into "group" ("name") values ($1)';
		log(
			new ORPCError("CONFLICT", {
				cause: new AppErrors.ConflictError({
					reason: "ALREADY_EXISTS",
					message: "This entry already exists.",
					cause: new SqlError.SqlError({
						reason: new SqlError.UniqueViolation({
							constraint: "group_organization_name_unique",
							message: `Failed query: ${statement}`,
							cause: Object.assign(new Error("duplicate key value"), {
								code: "23505",
							}),
						}),
					}),
				}),
			}),
		);

		expect(logged).toEqual([
			"Info ORPC procedure failed",
		]);
		expect(annotations).toMatchObject({
			"error.tag": "ConflictError",
			"db.error.reason": "UniqueViolation",
			"db.response.status_code": "23505",
			"db.constraint": "group_organization_name_unique",
		});
		expect(JSON.stringify(annotations)).not.toContain(statement);
	});

	test("a database failure keeps its diagnostics", () => {
		log(
			new SqlError.SqlError({
				reason: new SqlError.LockTimeoutError({
					cause: Object.assign(new Error("lock timeout"), {
						code: "55P03",
					}),
				}),
			}),
		);

		expect(logged).toEqual([
			"Error ORPC procedure failed",
		]);
		expect(annotations).toMatchObject({
			"db.error.reason": "LockTimeoutError",
			"db.response.status_code": "55P03",
		});
	});

	test("a client abort is not logged", () => {
		log(new DOMException("The connection was closed.", "AbortError"));

		expect(logged).toEqual([]);
	});
});
