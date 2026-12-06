import { describe, expect, test } from "bun:test";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { onError, os } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { z } from "zod/v4";
import { installZodErrorMap } from "@/lib/errors/zod-error-map";
import { withLocale } from "@/lib/locale/with-locale";
import { m } from "@/paraglide/messages";
import { describeValidationFailure, errorStatuses } from "./validation";

installZodErrorMap();

type ErrorBody = {
	code: string;
	data?: {
		fieldErrors?: Record<string, string[]>;
	};
};

const router = {
	echo: os
		.input(
			z.object({
				name: z.string().max(3),
			}),
		)
		.output(
			z.object({
				name: z.string().max(3),
			}),
		)
		.handler(({ input }) => ({
			name: input.name === "bad" ? "too long" : input.name,
		})),
};

const handlers = [
	{
		name: "rpc",
		handler: new RPCHandler(router, {
			clientInterceptors: [
				onError(describeValidationFailure),
			],
			errorStatuses,
		}),
		body: (name: string) =>
			JSON.stringify({
				json: {
					name,
				},
			}),
		error: (decoded: unknown) =>
			(
				decoded as {
					json: ErrorBody;
				}
			).json,
	},
	{
		name: "openapi",
		handler: new OpenAPIHandler(router, {
			clientInterceptors: [
				onError(describeValidationFailure),
			],
			errorStatuses,
		}),
		body: (name: string) =>
			JSON.stringify({
				name,
			}),
		error: (decoded: unknown) => decoded as ErrorBody,
	},
];

describe.each(handlers)("$name handler", ({ handler, body, error }) => {
	const echo = async (name: string) => {
		const { response } = await withLocale("de", () =>
			handler.handle(
				new Request("http://localhost/echo", {
					method: "POST",
					headers: {
						"content-type": "application/json",
					},
					body: body(name),
				}),
				{
					context: {},
				},
			),
		);
		if (!response) throw new Error("no procedure matched");
		const text = await response.text();
		return {
			status: response.status,
			text,
		};
	};

	test("answers a rejected input with 400 and the failing field in the request's language", async () => {
		const { status, text } = await echo("long");
		const failure = error(JSON.parse(text));

		expect(status).toBe(400);
		expect(failure.code).toBe("INPUT_VALIDATION_FAILED");
		expect(failure.data?.fieldErrors?.name).toEqual([
			m.error_validation_string_too_big(
				{
					maximum: 3,
				},
				{
					locale: "de",
				},
			),
		]);
	});

	test("answers a rejected output with 500", async () => {
		const { status, text } = await echo("bad");

		expect(status).toBe(500);
		expect(text).toContain("OUTPUT_VALIDATION_FAILED");
	});

	test("answers a valid call with 200", async () => {
		expect((await echo("ok")).status).toBe(200);
	});
});
