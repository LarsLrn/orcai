import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import { readRevision } from "@/lib/authz/zed-token";
import {
	botSetupCoverage,
	canEditBotSetup,
	findBotSetup,
	requireBotSetupEditor,
	saveBotSetup,
} from "@/lib/bots/bot-setup";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";
import { requireEntityAccess } from "@/lib/orpc/middlewares/permission";

const findSetup = authed.botSetup.find
	.use(requireOrganization())
	.use(
		requireEntityAccess("bot", "read", {
			entityId: "botId",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const [setup, canEdit] = yield* Effect.all(
			[
				findBotSetup({
					botId: input.botId,
					organizationId: context.auth.session.activeOrganizationId,
				}),
				canEditBotSetup({
					botId: input.botId,
					organizationId: context.auth.session.activeOrganizationId,
					userId: context.auth.user.id,
					zedToken: readRevision(context, input),
				}),
			],
			{
				concurrency: "unbounded",
			},
		).pipe(permissionRead(errors));

		return {
			data: {
				setup,
				canEdit,
			},
		};
	});

const saveSetup = authed.botSetup.save
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		return {
			data: yield* saveBotSetup({
				botId: input.botId,
				organizationId: context.auth.session.activeOrganizationId,
				userId: context.auth.user.id,
				zedToken: readRevision(context, input),
				setup: input.setup,
			}).pipe(
				withPermissionsUnavailable,
				Effect.catchTags(
					Struct.pick(declaredErrors(errors), [
						"BadRequestError",
						"ForbiddenError",
						"NotFoundError",
						"UnavailableError",
					]),
					Effect.die,
				),
			),
		};
	});

/** Only setup editors see who the bot is shared with and whether they are covered. */
const setupCoverage = authed.botSetup.coverage
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const declared = declaredErrors(errors);
		yield* requireBotSetupEditor({
			botId: input.botId,
			organizationId: context.auth.session.activeOrganizationId,
			userId: context.auth.user.id,
			zedToken: readRevision(context, input),
		}).pipe(
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declared, [
					"ForbiddenError",
					"UnavailableError",
				]),
				Effect.die,
			),
		);
		return {
			data: yield* botSetupCoverage({
				botId: input.botId,
				organizationId: context.auth.session.activeOrganizationId,
				modelId: input.modelId,
				viewer: {
					userId: context.auth.user.id,
					zedToken: readRevision(context, input),
				},
			}).pipe(
				withPermissionsUnavailable,
				Effect.catchTags(
					Struct.pick(declared, [
						"NotFoundError",
						"UnavailableError",
					]),
					Effect.die,
				),
			),
		};
	});

export const botSetupRouter = {
	find: findSetup,
	save: saveSetup,
	coverage: setupCoverage,
};
