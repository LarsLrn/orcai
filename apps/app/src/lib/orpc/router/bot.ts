import type { BotId } from "@orcai/core";
import { DB, dbSchema, ownerColumns } from "@orcai/db";
import { type Block, isBehaviour, isRepository } from "@orcai/schema";
import { and, desc, eq, getColumns } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { hasCapability } from "@/lib/authz/capabilities";
import { requirePermitted } from "@/lib/authz/content-access";
import { getEntityCapabilities } from "@/lib/authz/entity-capabilities";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import {
	deleteResourcesWithAuthorization,
	writePermitted,
} from "@/lib/authz/resource-lifecycle";
import { readRevision } from "@/lib/authz/zed-token";
import {
	favouriteOf,
	isFavourite,
	setBotFavourite,
} from "@/lib/bots/bot-favourites";
import { loadBotEditor, saveBotGraph } from "@/lib/bots/bot-graph";
import { listBotTiles } from "@/lib/bots/bot-list";
import { botReadiness, requireReadyBot } from "@/lib/bots/bot-readiness";
import * as AppErrors from "@/lib/effect/utils/errors";
import { libraryAccess } from "@/lib/library/library-access";
import { homeOrganizations } from "@/lib/library/tile-details";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";
import { requireEntityAccess } from "@/lib/orpc/middlewares/permission";

const listBots = authed.bot.list.use(requireOrganization()).effect(function* ({
	input,
	context,
	errors,
}) {
	const reader = {
		userId: context.auth.user.id,
		organizationId: context.auth.session.activeOrganizationId,
		zedToken: readRevision(context, input),
	};
	return yield* listBotTiles({
		input,
		reader,
		access: yield* libraryAccess(reader),
	}).pipe(permissionRead(errors));
});

const findBot = authed.bot.find
	.use(requireOrganization())
	.use(
		requireEntityAccess("bot", "read", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;

		const [bot] = yield* db
			.select({
				...getColumns(dbSchema.bot),
				isFavourite,
				owner: ownerColumns,
			})
			.from(dbSchema.bot)
			.innerJoin(dbSchema.user, eq(dbSchema.user.id, dbSchema.bot.userId))
			.leftJoin(dbSchema.botFavourite, favouriteOf(context.auth.user.id))
			.where(eq(dbSchema.bot.id, input.id))
			.pipe(Effect.orDie);

		if (!bot) {
			return yield* declaredErrors(errors).NotFoundError(
				new AppErrors.NotFoundError({
					reason: "BOT_NOT_FOUND",
					message: "Bot not found",
				}),
			);
		}

		const blockIds = yield* db
			.select({
				...getColumns(dbSchema.botBlock),
			})
			.from(dbSchema.botBlock)
			.where(eq(dbSchema.botBlock.botId, bot.id))
			.pipe(Effect.orDie);
		const [capabilities, homes] = yield* Effect.all(
			[
				getEntityCapabilities({
					entityType: "bot",
					entityId: bot.id,
					userId: context.auth.user.id,
					organizationId: context.auth.session.activeOrganizationId,
					zedToken: readRevision(context, input),
				}),
				homeOrganizations(
					"bot",
					[
						bot.id,
					],
					context.auth.session.activeOrganizationId,
				),
			],
			{
				concurrency: "unbounded",
			},
		).pipe(permissionRead(errors));

		return {
			data: {
				...bot,
				blockIds: blockIds.map((b) => b.blockId),
				capabilities,
				homeOrganization: homes(bot.id),
				readiness: hasCapability(capabilities, "edit")
					? yield* botReadiness(bot.id).pipe(Effect.orDie)
					: [],
			},
		};
	});

const findBotContents = authed.bot.findContents
	.use(requireOrganization())
	.use(
		requireEntityAccess("bot", "read", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input }) {
		const blocks = yield* (yield* DB)
			.select({
				...getColumns(dbSchema.block),
			})
			.from(dbSchema.botBlock)
			.innerJoin(
				dbSchema.block,
				eq(dbSchema.block.id, dbSchema.botBlock.blockId),
			)
			.where(
				and(
					eq(dbSchema.botBlock.botId, input.id),
					eq(dbSchema.block.status, "ready"),
				),
			)
			.orderBy(desc(dbSchema.block.createdAt), desc(dbSchema.block.id))
			.pipe(
				Effect.orDie,
				Effect.map((rows) => rows as Block[]),
			);

		return {
			data: {
				behaviour: blocks.find(isBehaviour) ?? null,
				repositories: blocks.filter(isRepository),
			},
		};
	});

const findBotEditor = authed.bot.findEditor
	.use(requireOrganization())
	.use(
		requireEntityAccess("bot", "edit", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		return yield* loadBotEditor({
			id: input.id,
			userId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
			zedToken: readRevision(context, input),
		}).pipe(
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"NotFoundError",
					"UnavailableError",
				]),
				Effect.die,
			),
		);
	});

const saveBot = authed.bot.save
	.use(
		requireOrganization((input: { id?: BotId | undefined }) =>
			input.id ? "read" : "create_bot",
		),
	)
	.effect(function* ({ input, context, errors }) {
		const declared = declaredErrors(errors);
		const resolvedZedToken = readRevision(context, input);

		if (input.id)
			yield* requirePermitted(
				"bot",
				[
					input.id,
				],
				{
					userId: context.auth.user.id,
					zedToken: resolvedZedToken,
				},
				"edit",
			).pipe(
				Effect.catchTags(
					Struct.pick(declared, [
						"ForbiddenError",
						"NotFoundError",
						"UnavailableError",
					]),
					Effect.die,
				),
			);

		return yield* saveBotGraph({
			input,
			userId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
			zedToken: resolvedZedToken,
		}).pipe(
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declared, [
					"BadRequestError",
					"ForbiddenError",
					"NotFoundError",
					"UnavailableError",
				]),
				Effect.die,
			),
		);
	});

const publishBot = authed.bot.publish
	.use(requireOrganization())
	.use(
		requireEntityAccess("bot", "edit", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const declared = declaredErrors(errors);
		const db = yield* DB;
		yield* writePermitted(
			{
				resourceType: "bot",
				resourceIds: [
					input.id,
				],
				permission: "edit",
				actor: {
					userId: context.auth.user.id,
					zedToken: readRevision(context, input),
				},
			},
			Effect.gen(function* () {
				yield* requireReadyBot(input.id);

				yield* db
					.update(dbSchema.bot)
					.set({
						status: "ready",
						updatedAt: new Date(),
					})
					.where(eq(dbSchema.bot.id, input.id));
			}),
		).pipe(
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declared, [
					"BadRequestError",
					"ForbiddenError",
					"NotFoundError",
					"UnavailableError",
				]),
				Effect.die,
			),
		);
		const updatedEditor = yield* loadBotEditor({
			id: input.id,
			userId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
		}).pipe(
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declared, [
					"NotFoundError",
					"UnavailableError",
				]),
				Effect.die,
			),
		);

		return {
			data: {
				...updatedEditor.data,
				status: "ready" as const,
			},
		};
	});

const setFavourite = authed.bot.setFavourite
	.use(
		requireEntityAccess("bot", "read", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		return yield* setBotFavourite({
			botId: input.id,
			userId: context.auth.user.id,
			favourite: input.favourite,
		}).pipe(
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"BadRequestError",
					"NotFoundError",
				]),
				Effect.die,
			),
		);
	});

const deleteBots = authed.bot.delete.effect(function* ({
	input,
	context,
	errors,
}) {
	yield* deleteResourcesWithAuthorization({
		resourceType: "bot",
		resourceIds: input.refs.map((ref) => ref.id),
		actor: {
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		},
	}).pipe(
		withPermissionsUnavailable,
		Effect.catchTags(
			Struct.pick(declaredErrors(errors), [
				"ForbiddenError",
				"NotFoundError",
				"UnavailableError",
			]),
			Effect.die,
		),
	);

	return {
		success: true,
		message: "Bots deleted successfully",
	};
});

export const botRouter = {
	list: listBots,
	find: findBot,
	findContents: findBotContents,
	findEditor: findBotEditor,
	save: saveBot,
	publish: publishBot,
	setFavourite,
	delete: deleteBots,
};
