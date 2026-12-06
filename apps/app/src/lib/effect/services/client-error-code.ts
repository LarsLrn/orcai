import { COMMON_ERROR_STATUSES } from "@orpc/server";

/** Whether the RPC handler answers `code` with a 4xx status; codes it has no status for get 500. */
export const isClientErrorCode = (code: string): boolean =>
	Object.hasOwn(COMMON_ERROR_STATUSES, code) &&
	COMMON_ERROR_STATUSES[code as keyof typeof COMMON_ERROR_STATUSES] < 500;
