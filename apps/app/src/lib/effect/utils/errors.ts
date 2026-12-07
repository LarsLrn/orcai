import { uniqueViolationConstraint } from "@orcai/db";
import type {
	AnyErrorParams,
	ErrorReason,
	ErrorReasonProps,
	ErrorReasonWithParams,
	NotFoundEntity,
} from "@orcai/schema";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

// Resource and auth errors
// `message` is for logs only; the client receives `reason` and `params`.

// Neither carries params, so only reasons without params fit.
type ReasonWithoutParams = Exclude<ErrorReason, ErrorReasonWithParams>;

export class NotFoundError extends Data.TaggedError("NotFoundError")<{
	readonly reason?: ReasonWithoutParams;
	readonly entity?: NotFoundEntity;
	readonly id?: string;
	readonly message?: string;
	readonly cause?: unknown;
}> {}

export class UnauthorizedError extends Data.TaggedError("UnauthorizedError")<{
	readonly reason?: ReasonWithoutParams;
	readonly message?: string;
	readonly cause?: unknown;
}> {}

// A class instance cannot be a union, so the reason-to-params link is enforced
// on the constructor and the instance carries the loose shape.
type ReasonCarrier = {
	readonly reason: ErrorReason;
	readonly params?: AnyErrorParams;
};

type ReasonedConstructor<Instance, Props> = (new (
	props: Props & ErrorReasonProps,
) => Instance) & {
	readonly prototype: Instance;
};

type ConflictProps = {
	readonly message?: string;
	readonly cause?: unknown;
};

class ConflictErrorClass extends Data.TaggedError("ConflictError")<
	ConflictProps & ReasonCarrier
> {}

export type ConflictError = ConflictErrorClass;
export const ConflictError = ConflictErrorClass as ReasonedConstructor<
	ConflictErrorClass,
	ConflictProps
>;

type ForbiddenData = {
	readonly permission?: string;
	readonly entityType?: string;
	readonly zedToken?: string;
};

type ForbiddenProps = {
	readonly message?: string;
	readonly data?: ForbiddenData;
	readonly cause?: unknown;
};

class ForbiddenErrorClass extends Data.TaggedError("ForbiddenError")<
	ForbiddenProps & ReasonCarrier
> {}

export type ForbiddenError = ForbiddenErrorClass;
export const ForbiddenError = ForbiddenErrorClass as ReasonedConstructor<
	ForbiddenErrorClass,
	ForbiddenProps
>;

type BadRequestProps = {
	readonly message: string;
	readonly cause?: unknown;
};

class BadRequestErrorClass extends Data.TaggedError("BadRequestError")<
	BadRequestProps & ReasonCarrier
> {}

export type BadRequestError = BadRequestErrorClass;
export const BadRequestError = BadRequestErrorClass as ReasonedConstructor<
	BadRequestErrorClass,
	BadRequestProps
>;

/** The answer to an upload its route refuses. */
export const uploadRefused = ({
	rejection,
}: {
	readonly rejection: ErrorReasonProps;
}) =>
	new BadRequestError({
		...rejection,
		message: `Upload refused: ${rejection.reason}.`,
	});

/** A write that breaks the unique `constraint` fails as taken, with `message` for the log. */
export const failOnUnique =
	(constraint: string, message: string) =>
	<A, E, R>(write: Effect.Effect<A, E, R>) =>
		write.pipe(
			Effect.catchIf(
				(error) => uniqueViolationConstraint(error) === constraint,
				(cause) =>
					Effect.fail(
						new ConflictError({
							reason: "ALREADY_EXISTS",
							message,
							cause,
						}),
					),
			),
		);

type UnavailableProps = {
	readonly message: string;
	readonly cause?: unknown;
};

class UnavailableErrorClass extends Data.TaggedError("UnavailableError")<
	UnavailableProps & ReasonCarrier
> {}

export type UnavailableError = UnavailableErrorClass;
export const UnavailableError = UnavailableErrorClass as ReasonedConstructor<
	UnavailableErrorClass,
	UnavailableProps
>;

export class AuthzError extends Data.TaggedError("AuthzError")<{
	reason: "outbox_enqueue_failed" | "projection_failed";
	cause: unknown;
}> {}

export class InternalError extends Data.TaggedError("InternalError")<{
	readonly operation: string;
	readonly cause: unknown;
}> {}
