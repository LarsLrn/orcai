import type { ChatMessageId } from "@orcai/core";
import { DB, dbSchema } from "@orcai/db";
import { and, count, desc, eq, gte, lt } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { isEmptyMessage } from "@/lib/ai/turn/reply-store";
import * as AppErrors from "@/lib/effect/utils/errors";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { requireEntityPermission } from "@/lib/orpc/middlewares/permission";

const listChatMessages = authed.chatMessage.list
	.use(
		requireEntityPermission("chat", "read", {
			entityId: "chatId",
		}),
	)
	.effect(function* ({ input }) {
		const db = yield* DB;
		const inChat = eq(dbSchema.chatMessage.chatId, input.chatId);

		const [through] = input.through
			? yield* db
					.select({
						count: count(),
					})
					.from(dbSchema.chatMessage)
					.where(
						and(
							inChat,
							gte(
								dbSchema.chatMessage.position,
								db
									.select({
										position: dbSchema.chatMessage.position,
									})
									.from(dbSchema.chatMessage)
									.where(
										and(inChat, eq(dbSchema.chatMessage.id, input.through)),
									),
							),
						),
					)
					.pipe(Effect.orDie)
			: [];
		const limit = Math.max(input.limit, through?.count ?? 0);

		const rows = yield* db
			.select()
			.from(dbSchema.chatMessage)
			.where(
				and(
					inChat,
					input.before === undefined
						? undefined
						: lt(dbSchema.chatMessage.position, input.before),
				),
			)
			.orderBy(desc(dbSchema.chatMessage.position))
			.limit(limit + 1)
			.pipe(Effect.orDie);

		return {
			data: rows
				.slice(0, limit)
				.reverse()
				.filter((message) => !isEmptyMessage(message)),
			hasMore: rows.length > limit,
		};
	});

const chatMessageNotFound = (id: ChatMessageId) =>
	new AppErrors.NotFoundError({
		reason: "CHAT_MESSAGE_NOT_FOUND",
		id,
		message: "Chat message not found",
	});

const findChatMessage = authed.chatMessage.find
	.use(
		requireEntityPermission("chat", "read", {
			entityId: "chatId",
		}),
	)
	.effect(function* ({ input, errors }) {
		const db = yield* DB;

		const message = yield* db.query.chatMessage
			.findFirst({
				where: {
					AND: [
						{
							id: {
								eq: input.id,
							},
						},
						{
							chatId: {
								eq: input.chatId,
							},
						},
					],
				},
			})
			.pipe(Effect.orDie);
		if (!message)
			return yield* declaredErrors(errors).NotFoundError(
				chatMessageNotFound(input.id),
			);

		return {
			data: message,
		};
	});

const listChatMessageRatings = authed.chatMessage.listRatings
	.use(
		requireEntityPermission("chat", "read", {
			entityId: "chatId",
		}),
	)
	.effect(function* ({ input, context }) {
		const db = yield* DB;

		const data = yield* db
			.select({
				messageId: dbSchema.chatMessageRating.messageId,
				rating: dbSchema.chatMessageRating.rating,
			})
			.from(dbSchema.chatMessageRating)
			.innerJoin(
				dbSchema.chatMessage,
				eq(dbSchema.chatMessage.id, dbSchema.chatMessageRating.messageId),
			)
			.where(
				and(
					eq(dbSchema.chatMessage.chatId, input.chatId),
					eq(dbSchema.chatMessageRating.userId, context.auth.user.id),
				),
			)
			.pipe(Effect.orDie);

		return {
			data,
		};
	});

const rateChatMessage = authed.chatMessage.rate
	.use(
		requireEntityPermission("chat", "read", {
			entityId: "chatId",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const userId = context.auth.user.id;

		const [message] = yield* db
			.select({
				id: dbSchema.chatMessage.id,
			})
			.from(dbSchema.chatMessage)
			.where(
				and(
					eq(dbSchema.chatMessage.id, input.id),
					eq(dbSchema.chatMessage.chatId, input.chatId),
				),
			)
			.pipe(Effect.orDie);

		if (!message) {
			return yield* declaredErrors(errors).NotFoundError(
				chatMessageNotFound(input.id),
			);
		}

		if (input.rating === null) {
			yield* db
				.delete(dbSchema.chatMessageRating)
				.where(
					and(
						eq(dbSchema.chatMessageRating.messageId, input.id),
						eq(dbSchema.chatMessageRating.userId, userId),
					),
				)
				.pipe(Effect.orDie);
		} else {
			yield* db
				.insert(dbSchema.chatMessageRating)
				.values({
					messageId: input.id,
					userId,
					rating: input.rating,
				})
				.onConflictDoUpdate({
					target: [
						dbSchema.chatMessageRating.messageId,
						dbSchema.chatMessageRating.userId,
					],
					set: {
						rating: input.rating,
						updatedAt: new Date(),
					},
				})
				.pipe(Effect.orDie);
		}

		return {
			data: {
				messageId: input.id,
				rating: input.rating,
			},
		};
	});

export const chatMessageRouter = {
	list: listChatMessages,
	find: findChatMessage,
	listRatings: listChatMessageRatings,
	rate: rateChatMessage,
};
