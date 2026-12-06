import type { ChatId, OrganizationId, UserId } from "@orcai/core";
import { DB, dbSchema } from "@orcai/db";
import type { Block } from "@orcai/schema";
import type { ReadRevision } from "@orcai/spice-db";
import { and, eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import {
	requireUsableInOrganization,
	usableInOrganization,
} from "@/lib/authz/organization-use";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import { readRevision } from "@/lib/authz/zed-token";
import { chatBotUsable, requireWritableChat } from "@/lib/chats/read-only";
import * as AppErrors from "@/lib/effect/utils/errors";
import { authed } from "@/lib/orpc/implementation/authed";
import {
	type DeclaredErrorConstructors,
	declaredErrors,
} from "@/lib/orpc/implementation/declared-errors";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";
import { requireEntityPermission } from "@/lib/orpc/middlewares/permission";
import { assistantConversationImmutable } from "./helpers/assistant-conversation";

/** The chat whose blocks the caller changes, if it takes writes in the active organisation. */
const writableChat = (
	params: {
		chatId: ChatId;
		userId: UserId;
		activeOrganizationId: OrganizationId;
		zedToken: ReadRevision | undefined;
	},
	errors: DeclaredErrorConstructors,
) =>
	Effect.gen(function* () {
		const declared = declaredErrors(errors);
		const chat = yield* (yield* DB).query.chat
			.findFirst({
				where: {
					id: {
						eq: params.chatId,
					},
				},
			})
			.pipe(Effect.orDie);

		if (!chat) {
			return yield* declared.NotFoundError(
				new AppErrors.NotFoundError({
					reason: "CHAT_NOT_FOUND",
					id: params.chatId,
					message: "Chat not found",
				}),
			);
		}

		if (chat.kind === "assistant") {
			return yield* declared.BadRequestError(assistantConversationImmutable());
		}
		yield* requireWritableChat(chat, {
			activeOrganizationId: params.activeOrganizationId,
			botUsable: chatBotUsable(chat, {
				userId: params.userId,
				zedToken: params.zedToken,
			}),
		}).pipe(
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declared, [
					"BadRequestError",
					"UnavailableError",
				]),
				Effect.die,
			),
		);
		return chat;
	});

const listChatBlocks = authed.chatBlock.list
	.use(
		requireEntityPermission("chat", "read", {
			entityId: "chatId",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const resolvedZedToken = readRevision(context, input);

		const chatBlocks = yield* db.query.chatBlock
			.findMany({
				where: {
					chatId: {
						eq: input.chatId,
					},
				},
			})
			.pipe(Effect.orDie);

		if (chatBlocks.length === 0) {
			return {
				data: [] as Block[],
			};
		}

		const blockIds = chatBlocks.map((cb) => cb.blockId);
		const blocks = yield* db.query.block
			.findMany({
				where: {
					id: {
						in: blockIds,
					},
				},
			})
			.pipe(Effect.orDie);
		if (blocks.length === 0) {
			return {
				data: [] as Block[],
			};
		}

		const [chat] = yield* db
			.select({
				organizationId: dbSchema.chat.organizationId,
			})
			.from(dbSchema.chat)
			.where(eq(dbSchema.chat.id, input.chatId))
			.pipe(Effect.orDie);
		const allowedBlockIds = yield* usableInOrganization({
			resourceType: "block",
			resourceIds: blocks.map((block) => block.id),
			userId: context.auth.user.id,
			organizationId: chat?.organizationId,
			zedToken: resolvedZedToken,
		}).pipe(permissionRead(errors));

		return {
			data: blocks.filter((block) => allowedBlockIds.has(block.id)) as Block[],
		};
	});

const attachChatBlock = authed.chatBlock.attach
	.use(requireOrganization())
	.use(
		requireEntityPermission("chat", "edit", {
			entityId: "chatId",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const declared = declaredErrors(errors);
		const db = yield* DB;
		const resolvedZedToken = readRevision(context, input);
		const chat = yield* writableChat(
			{
				chatId: input.chatId,
				userId: context.auth.user.id,
				activeOrganizationId: context.auth.session.activeOrganizationId,
				zedToken: resolvedZedToken,
			},
			errors,
		);

		if (chat.botId) {
			return yield* declared.BadRequestError(
				new AppErrors.BadRequestError({
					reason: "CHAT_BOT_BLOCKS_IMMUTABLE",
					message: "Cannot attach blocks directly to chats linked to a bot.",
				}),
			);
		}

		yield* requireUsableInOrganization({
			resourceType: "block",
			resourceIds: [
				input.blockId,
			],
			userId: context.auth.user.id,
			organizationId: chat.organizationId,
			zedToken: resolvedZedToken,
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

		const block = yield* db.query.block
			.findFirst({
				where: {
					id: {
						eq: input.blockId,
					},
				},
			})
			.pipe(Effect.orDie);
		if (!block) {
			return yield* declared.NotFoundError(
				new AppErrors.NotFoundError({
					reason: "BLOCK_NOT_FOUND",
					id: input.blockId,
					message: "Block not found",
				}),
			);
		}

		if (block.type === "behaviour") {
			const existingBehaviourAttachments = yield* db
				.select({
					blockId: dbSchema.chatBlock.blockId,
				})
				.from(dbSchema.chatBlock)
				.innerJoin(
					dbSchema.block,
					eq(dbSchema.block.id, dbSchema.chatBlock.blockId),
				)
				.where(
					and(
						eq(dbSchema.chatBlock.chatId, input.chatId),
						eq(dbSchema.block.type, "behaviour"),
					),
				)
				.pipe(Effect.orDie);

			const hasOtherBehaviour = existingBehaviourAttachments.some(
				(attachment) => attachment.blockId !== input.blockId,
			);

			if (hasOtherBehaviour) {
				return yield* declared.BadRequestError(
					new AppErrors.BadRequestError({
						reason: "CHAT_BEHAVIOUR_ALREADY_ATTACHED",
						message:
							"This chat already has a behaviour attached. Remove it before attaching another one.",
					}),
				);
			}
		}

		const [chatBlock] = yield* db
			.insert(dbSchema.chatBlock)
			.values({
				chatId: input.chatId,
				blockId: input.blockId,
			})
			.onConflictDoNothing()
			.returning()
			.pipe(Effect.orDie);

		return {
			data: chatBlock ?? {
				chatId: input.chatId,
				blockId: input.blockId,
				createdAt: new Date(),
			},
		};
	});

const detachChatBlock = authed.chatBlock.detach
	.use(requireOrganization())
	.use(
		requireEntityPermission("chat", "edit", {
			entityId: "chatId",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const chat = yield* writableChat(
			{
				chatId: input.chatId,
				userId: context.auth.user.id,
				activeOrganizationId: context.auth.session.activeOrganizationId,
				zedToken: readRevision(context, input),
			},
			errors,
		);

		if (chat.botId) {
			return yield* declaredErrors(errors).BadRequestError(
				new AppErrors.BadRequestError({
					reason: "CHAT_BOT_BLOCKS_IMMUTABLE",
					message: "Cannot detach blocks directly from chats linked to a bot.",
				}),
			);
		}

		yield* db
			.delete(dbSchema.chatBlock)
			.where(
				and(
					eq(dbSchema.chatBlock.chatId, input.chatId),
					eq(dbSchema.chatBlock.blockId, input.blockId),
				),
			)
			.pipe(Effect.orDie);

		return {
			success: true,
			message: "Block detached from chat",
		};
	});

export const chatBlockRouter = {
	list: listChatBlocks,
	attach: attachChatBlock,
	detach: detachChatBlock,
};
