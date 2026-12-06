import {
	errorDataSchema,
	forbiddenErrorDataSchema,
	notFoundErrorDataSchema,
} from "@orcai/schema";
import { oc } from "@orpc/contract";

/** For an operation that runs without a session. */
export const withoutSession = <Operation extends object>(
	operation: Operation,
) => ({
	...operation,
	security: [],
});

export const base = oc.errors({
	FORBIDDEN: {
		data: forbiddenErrorDataSchema,
		message: "Forbidden access.",
	},
	UNAUTHORIZED: {
		data: errorDataSchema,
		message: "Unauthorized access.",
	},
	BAD_REQUEST: {
		data: errorDataSchema,
		message: "Bad request.",
	},
	CONFLICT: {
		data: errorDataSchema,
		message: "Conflict.",
	},
	NOT_FOUND: {
		data: notFoundErrorDataSchema,
		message: "Resource not found.",
	},
	SERVICE_UNAVAILABLE: {
		data: errorDataSchema,
		message: "Service unavailable.",
	},
	INTERNAL_SERVER_ERROR: {
		message: "Internal server error.",
	},
});
