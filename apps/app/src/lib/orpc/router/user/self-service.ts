import { DB, dbSchema } from "@orcai/db";
import { and, eq, ne } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { BetterAuth } from "@/lib/auth/better-auth";
import { permissionDenied } from "@/lib/authz/permission-denied";
import * as AppErrors from "@/lib/effect/utils/errors";
import { removeImage, setImage } from "@/lib/images/images";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { requirePreferencesMiddleware } from "@/lib/orpc/middlewares/auth";

const me = authed.user.me.effect(function* ({ context, errors }) {
	const db = yield* DB;

	const user = yield* db.query.user
		.findFirst({
			where: {
				id: {
					eq: context.auth.user.id,
				},
			},
		})
		.pipe(Effect.orDie);
	if (!user)
		return yield* declaredErrors(errors).NotFoundError(
			new AppErrors.NotFoundError({
				reason: "USER_NOT_FOUND",
				message: "User not found",
			}),
		);
	return {
		data: user,
	};
});

const updatePassword = authed.user.updatePassword.effect(function* ({
	input,
	context,
	errors,
}) {
	const db = yield* DB;
	const declared = declaredErrors(errors);

	const auth = yield* BetterAuth;
	const ctx = yield* Effect.promise(() => auth.$context);

	const account = yield* db.query.account
		.findFirst({
			where: {
				userId: {
					eq: context.auth.user.id,
				},
				providerId: "credential",
			},
		})
		.pipe(Effect.orDie);
	if (account?.password == null)
		return yield* declared.NotFoundError(
			new AppErrors.NotFoundError({
				reason: "PASSWORD_NOT_SET",
				message: "No password found for the user",
			}),
		);

	const passwordHash = account.password;
	const passwordMatches = yield* Effect.promise(() =>
		ctx.password.verify({
			password: input.currentPassword,
			hash: passwordHash,
		}),
	);
	if (!passwordMatches)
		return yield* declared.UnauthorizedError(
			new AppErrors.UnauthorizedError({
				reason: "CURRENT_PASSWORD_INCORRECT",
				message: "Current password is incorrect",
			}),
		);

	yield* Effect.promise(() => ctx.password.hash(input.password)).pipe(
		Effect.flatMap((newHash) =>
			Effect.promise(() =>
				ctx.internalAdapter.updatePassword(context.auth.user.id, newHash),
			),
		),
	);

	// Other sessions are revoked; the one making the change stays signed in.
	yield* db
		.delete(dbSchema.session)
		.where(
			and(
				eq(dbSchema.session.userId, context.auth.user.id),
				ne(dbSchema.session.id, context.auth.session.id),
			),
		)
		.pipe(Effect.orDie);

	return {
		success: true,
	};
});

const setTourState = authed.user.setTourState
	.use(requirePreferencesMiddleware)
	.effect(function* ({ input, context }) {
		const db = yield* DB;

		yield* db
			.update(dbSchema.user)
			.set({
				preferences: {
					...context.preferences,
					tours: {
						...context.preferences?.tours,
						[input.tourId]: input.state,
					},
				},
			})
			.where(eq(dbSchema.user.id, context.auth.user.id))
			.pipe(Effect.orDie);

		return {
			success: true,
		};
	});

const setActiveOrganization = authed.user.setActiveOrganization.effect(
	function* ({ input, context, errors }) {
		const db = yield* DB;
		const [membership] = yield* db
			.select({
				role: dbSchema.member.role,
			})
			.from(dbSchema.member)
			.where(
				and(
					eq(dbSchema.member.organizationId, input.organizationId),
					eq(dbSchema.member.userId, context.auth.user.id),
				),
			)
			.limit(1)
			.pipe(Effect.orDie);

		if (!membership)
			return yield* declaredErrors(errors).ForbiddenError(
				permissionDenied({
					entityType: "organization",
					permission: "read",
				}),
			);

		yield* db
			.update(dbSchema.session)
			.set({
				activeOrganizationId: input.organizationId,
			})
			.where(eq(dbSchema.session.id, context.auth.session.id))
			.pipe(Effect.orDie);

		return {
			success: true,
		};
	},
);

const setUserImage = authed.user.setImage.effect(function* ({
	input,
	context,
	errors,
}) {
	const image = yield* setImage({
		owner: {
			kind: "user",
			userId: context.auth.user.id,
		},
		uploaderId: context.auth.user.id,
		file: input.file,
	}).pipe(
		Effect.catchTags(
			Struct.pick(declaredErrors(errors), [
				"BadRequestError",
				"NotFoundError",
			]),
			Effect.die,
		),
	);

	return {
		data: {
			image,
		},
	};
});

const removeUserImage = authed.user.removeImage.effect(function* ({
	context,
	errors,
}) {
	yield* removeImage({
		kind: "user",
		userId: context.auth.user.id,
	}).pipe(
		Effect.catchTags(
			Struct.pick(declaredErrors(errors), [
				"NotFoundError",
			]),
			Effect.die,
		),
	);

	return {
		success: true,
	};
});

export const selfServiceRouter = {
	me,
	setImage: setUserImage,
	removeImage: removeUserImage,
	updatePassword,
	setTourState,
	setActiveOrganization,
};
