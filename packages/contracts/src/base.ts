import {
	errorDataSchema,
	forbiddenErrorDataSchema,
	notFoundErrorDataSchema,
} from "@orcai/schema";
import { error, oc } from "@orpc/contract";

/** For an operation that runs without a session. */
export const withoutSession = <Operation extends object>(
	operation: Operation,
) => ({
	...operation,
	security: [],
});

export const Forbidden = error("FORBIDDEN", {
	data: forbiddenErrorDataSchema,
	message: "Forbidden access.",
});

export const Unauthorized = error("UNAUTHORIZED", {
	data: errorDataSchema,
	message: "Unauthorized access.",
});

export const BadRequest = error("BAD_REQUEST", {
	data: errorDataSchema,
	message: "Bad request.",
});

export const Conflict = error("CONFLICT", {
	data: errorDataSchema,
	message: "Conflict.",
});

export const NotFound = error("NOT_FOUND", {
	data: notFoundErrorDataSchema,
	message: "Resource not found.",
});

export const ServiceUnavailable = error("SERVICE_UNAVAILABLE", {
	data: errorDataSchema,
	message: "Service unavailable.",
});

export const base = oc.errors({
	FORBIDDEN: Forbidden,
	UNAUTHORIZED: Unauthorized,
	BAD_REQUEST: BadRequest,
	CONFLICT: Conflict,
	NOT_FOUND: NotFound,
	SERVICE_UNAVAILABLE: ServiceUnavailable,
	INTERNAL_SERVER_ERROR: {
		message: "Internal server error.",
	},
});
