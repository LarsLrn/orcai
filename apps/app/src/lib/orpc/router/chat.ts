import type { ChatId, ChatMessageId } from "@orcai/core";
import {
	buildOrderBy,
	chatMessageSearchText,
	chatMessageSearchVector,
	chatTitleSearchVector,
	DB,
	dbSchema,
	idIn,
	pageOf,
	type SortExpression,
} from "@orcai/db";
import { type ChatSortKey, readableChatMessageParts } from "@orcai/schema";
import { permittedEntityIds } from "@orcai/spice-db";
import {
	and,
	asc,
	count,
	desc,
	eq,
	exists,
	getColumns,
	inArray,
	lt,
	lte,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { v4 as uuidv4 } from "uuid";
import { closeCopiedToolParts } from "@/lib/ai/messages/close-pending-tool-parts";
import { isEmptyMessage } from "@/lib/ai/turn/reply-store";
import { requireUsableInOrganization } from "@/lib/authz/organization-use";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import { writeRelationships } from "@/lib/authz/relationship-write";
import { readRevision } from "@/lib/authz/zed-token";
import { findBotSetup } from "@/lib/bots/bot-setup";
import { deleteChatsWhere, insertChat } from "@/lib/chats/chat-lifecycle";
import { checkChatModel, checkMaxTokens } from "@/lib/chats/chat-model";
import {
	defaultChatModel,
	startingConfig,
} from "@/lib/chats/default-chat-model";
import { effectiveModel } from "@/lib/chats/effective-model";
import {
	chatBotUsable,
	chatReadOnlyReason,
	requireWritableChat,
} from "@/lib/chats/read-only";
import * as AppErrors from "@/lib/effect/utils/errors";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";
import {
	type CheckManyPermissionInputFor,
	checkManyPermissionMiddleware,
	requireEntityPermission,
} from "@/lib/orpc/middlewares/permission";
import { assistantConversationImmutable } from "./helpers/assistant-conversation";
import {
	HEADLINE_OPTIONS,
	prefixTsQuery,
	snippetOf,
} from "./helpers/chat-search";

const listChats = authed.chat.list
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const userId = context.auth.user.id;
		const organizationId = context.auth.session.activeOrganizationId;

		// Read is ownership, so the user's own chats here are the candidates.
		const owned = yield* db
			.select({
				id: dbSchema.chat.id,
			})
			.from(dbSchema.chat)
			.where(
				and(
					eq(dbSchema.chat.organizationId, organizationId),
					eq(dbSchema.chat.userId, userId),
				),
			)
			.pipe(Effect.orDie);
		const allowedIds = yield* permittedEntityIds({
			entityIds: owned.map((chat) => chat.id),
			entityType: "chat",
			permission: "read",
			userId,
			zedToken: readRevision(context, input),
		}).pipe(permissionRead(errors));
		const search =
			input.filters?.search === undefined
				? undefined
				: prefixTsQuery(input.filters.search);
		const tsQuery = sql`to_tsquery('simple', ${search})`;
		const titleVector = chatTitleSearchVector(dbSchema.chat.title);
		const messageVector = chatMessageSearchVector(dbSchema.chatMessage.parts);
		const messageMatches = sql`${messageVector} @@ ${tsQuery}`;

		const conditions = [
			idIn(dbSchema.chat.id, [
				...allowedIds,
			]),
			eq(dbSchema.chat.organizationId, organizationId),
			// A search also finds the organisation's assistant conversations.
			search ? undefined : eq(dbSchema.chat.kind, "chat"),
			input.filters?.botId
				? eq(dbSchema.chat.botId, input.filters.botId)
				: undefined,
			search
				? or(
						sql`${titleVector} @@ ${tsQuery}`,
						exists(
							db
								.select({
									id: dbSchema.chatMessage.id,
								})
								.from(dbSchema.chatMessage)
								.where(
									and(
										eq(dbSchema.chatMessage.chatId, dbSchema.chat.id),
										messageMatches,
									),
								),
						),
					)
				: undefined,
		].filter((condition) => condition !== undefined);
		const whereClause = and(...conditions);

		const bestMessage = db
			.select({
				id: dbSchema.chatMessage.id,
				parts: dbSchema.chatMessage.parts,
				rank: sql<number>`ts_rank(${messageVector}, ${tsQuery})`.as("rank"),
			})
			.from(dbSchema.chatMessage)
			.where(
				and(eq(dbSchema.chatMessage.chatId, dbSchema.chat.id), messageMatches),
			)
			.orderBy(sql`rank desc`, desc(dbSchema.chatMessage.position))
			.limit(1)
			.as("best_message");
		// A title term weighs ten times one in a message.
		const rank = sql`greatest(ts_rank(setweight(${titleVector}, 'A'), ${tsQuery}), ${bestMessage.rank})`;

		const orderBy = buildOrderBy({
			sort: input.sort,
			allowlist: {
				title: dbSchema.chat.title,
				botName: dbSchema.bot.name,
				updatedAt: dbSchema.chat.updatedAt,
			} satisfies Record<ChatSortKey, SortExpression>,
			defaultOrder: [
				search ? desc(rank) : sql`${dbSchema.chat.pinnedAt} desc nulls last`,
				desc(dbSchema.chat.updatedAt),
			],
			tieBreaker: {
				id: "id",
				expression: dbSchema.chat.id,
			},
		});

		const rows = db
			.select({
				...getColumns(dbSchema.chat),
				botName: dbSchema.bot.name,
				match: search
					? sql<{
							messageId: ChatMessageId;
							headline: string;
						} | null>`case when ${bestMessage.id} is null then null else json_build_object('messageId', ${bestMessage.id}, 'headline', ts_headline('simple', ${chatMessageSearchText(bestMessage.parts)}, ${tsQuery}, ${HEADLINE_OPTIONS})) end`
					: sql<null>`null`,
			})
			.from(dbSchema.chat)
			.leftJoin(dbSchema.bot, eq(dbSchema.chat.botId, dbSchema.bot.id))
			.$dynamic();

		return yield* Effect.all(
			[
				(search ? rows.leftJoinLateral(bestMessage, sql`true`) : rows)
					.where(whereClause)
					.orderBy(...orderBy)
					.limit(input.pageSize)
					.offset(input.pageIndex * input.pageSize),
				db
					.select({
						count: count(),
					})
					.from(dbSchema.chat)
					.where(whereClause),
			],
			{
				concurrency: "unbounded",
			},
		).pipe(
			Effect.orDie,
			Effect.map(([rows, [countResult]]) => ({
				data: rows.map(({ match, ...chat }) => ({
					...chat,
					match: match && {
						messageId: match.messageId,
						snippet: snippetOf(match.headline),
					},
				})),
				rowCount: countResult.count,
			})),
		);
	});

/** Owner-only, so it needs no membership: the chats of organisations the user left. */
const listChatHistory = authed.chat.history.effect(function* ({
	input,
	context,
}) {
	const db = yield* DB;
	const whereClause = and(
		eq(dbSchema.chat.userId, context.auth.user.id),
		notExists(
			db
				.select({
					id: dbSchema.member.id,
				})
				.from(dbSchema.member)
				.where(
					and(
						eq(dbSchema.member.organizationId, dbSchema.chat.organizationId),
						eq(dbSchema.member.userId, context.auth.user.id),
					),
				),
		),
	);

	return yield* pageOf(
		db
			.select({
				...getColumns(dbSchema.chat),
				organizationName: dbSchema.organization.name,
				botName: dbSchema.bot.name,
			})
			.from(dbSchema.chat)
			.innerJoin(
				dbSchema.organization,
				eq(dbSchema.organization.id, dbSchema.chat.organizationId),
			)
			.leftJoin(dbSchema.bot, eq(dbSchema.chat.botId, dbSchema.bot.id))
			.where(whereClause),
		input,
		[
			desc(dbSchema.chat.updatedAt),
			desc(dbSchema.chat.id),
		],
	).pipe(Effect.orDie);
});

const chatNotFound = (id: ChatId) =>
	new AppErrors.NotFoundError({
		reason: "CHAT_NOT_FOUND",
		id,
		message: "Chat not found",
	});

const findChat = authed.chat.find
	.use(
		requireEntityPermission("chat", "read", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;

		const chat = yield* db.query.chat
			.findFirst({
				where: {
					id: {
						eq: input.id,
					},
				},
				with: {
					organization: {
						columns: {
							id: true,
							name: true,
						},
					},
					parentChat: {
						columns: {
							id: true,
							title: true,
						},
					},
					branches: {
						columns: {
							id: true,
							title: true,
							branchedFromMessageId: true,
							createdAt: true,
						},
						where: {
							branchedFromMessageId: {
								isNotNull: true,
							},
						},
						orderBy: {
							createdAt: "asc",
						},
					},
				},
			})
			.pipe(Effect.orDie);
		if (!chat)
			return yield* declaredErrors(errors).NotFoundError(
				chatNotFound(input.id),
			);

		const linkedIds = [
			...(chat.parentChat
				? [
						chat.parentChat.id,
					]
				: []),
			...chat.branches.map((branch) => branch.id),
		];
		const activeOrganizationId = context.auth.session.activeOrganizationId;
		const [readableIds, membership, botUsable] = yield* Effect.all(
			[
				permittedEntityIds({
					entityIds: linkedIds,
					entityType: "chat",
					permission: "read",
					userId: context.auth.user.id,
					zedToken: readRevision(context, input),
				}),
				chat.organizationId === activeOrganizationId
					? Effect.succeed(undefined)
					: db.query.member.findFirst({
							where: {
								organizationId: {
									eq: chat.organizationId,
								},
								userId: {
									eq: context.auth.user.id,
								},
							},
							columns: {
								id: true,
							},
						}),
				chatBotUsable(chat, {
					userId: context.auth.user.id,
					zedToken: readRevision(context, input),
				}),
			],
			{
				concurrency: "unbounded",
			},
		).pipe(permissionRead(errors));
		const isMember =
			chat.organizationId === activeOrganizationId || membership !== undefined;
		// Only who may still use the bot in the chat's organisation sees its live setup.
		const setup =
			chat.botId && isMember && botUsable
				? yield* findBotSetup({
						botId: chat.botId,
						organizationId: chat.organizationId,
					}).pipe(Effect.orDie)
				: null;

		return {
			data: {
				...chat,
				effectiveModel: effectiveModel(chat.config, setup),
				readOnly: chatReadOnlyReason(chat, {
					activeOrganizationId,
					isMember,
					botUsable,
				}),
				parentChat:
					chat.parentChat && readableIds.has(chat.parentChat.id)
						? chat.parentChat
						: null,
				branches: chat.branches.flatMap(
					({ branchedFromMessageId, ...branch }) =>
						branchedFromMessageId && readableIds.has(branch.id)
							? [
									{
										...branch,
										branchedFromMessageId,
									},
								]
							: [],
				),
			},
		};
	});

const botFeaturesImmutable = () =>
	new AppErrors.BadRequestError({
		reason: "CHAT_BOT_FEATURES_IMMUTABLE",
		message: "Cannot set features on chats linked to a bot.",
	});

/** The config keys a required bot setup decides. */
const MODEL_KEYS = [
	"modelId",
	"providerId",
	"temperature",
	"maxTokens",
	"topP",
	"frequencyPenalty",
	"presencePenalty",
] as const;

const createChat = authed.chat.create
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const declared = declaredErrors(errors);
		const organizationId = context.auth.session.activeOrganizationId;

		if (input.botId) {
			if (input.config?.features !== undefined) {
				return yield* declared.BadRequestError(botFeaturesImmutable());
			}

			yield* requireUsableInOrganization({
				resourceType: "bot",
				resourceIds: [
					input.botId,
				],
				userId: context.auth.user.id,
				organizationId,
				zedToken: readRevision(context),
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
		}

		const config = yield* startingConfig({
			config: input.config ?? {},
			setup: input.botId
				? yield* findBotSetup({
						botId: input.botId,
						organizationId,
					}).pipe(Effect.orDie)
				: null,
			organizationId,
			userId: context.auth.user.id,
		}).pipe(Effect.orDie);
		yield* checkChatModel({
			providerId: config.providerId,
			modelId: config.modelId,
			organizationId,
		}).pipe(
			Effect.catchTags(
				Struct.pick(declared, [
					"BadRequestError",
					"NotFoundError",
				]),
				Effect.die,
			),
		);
		yield* checkMaxTokens({
			modelId: config.modelId,
			maxTokens: config.maxTokens,
			organizationId,
		}).pipe(
			Effect.catchTags(
				Struct.pick(declared, [
					"BadRequestError",
				]),
				Effect.die,
			),
		);

		const { result: chat } = yield* writeRelationships(
			{
				organizationIds: [],
			},
			insertChat({
				title: input.title,
				userId: context.auth.user.id,
				botId: input.botId,
				config,
				organizationId,
			}),
		).pipe(
			Effect.catchTags(
				Struct.pick(declared, [
					"NotFoundError",
				]),
				Effect.die,
			),
		);

		return {
			data: chat,
		};
	});

const findDefaultModel = authed.chat.defaultModel
	.use(requireOrganization())
	.effect(function* ({ input, context }) {
		return {
			data: yield* defaultChatModel({
				organizationId: context.auth.session.activeOrganizationId,
				userId: context.auth.user.id,
				recommendedModelId: input.recommendedModelId ?? null,
			}).pipe(Effect.orDie),
		};
	});

const updateChat = authed.chat.update
	.use(requireOrganization())
	.use(
		requireEntityPermission("chat", "edit", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const declared = declaredErrors(errors);
		const db = yield* DB;
		const existingChat = yield* db.query.chat
			.findFirst({
				where: {
					id: {
						eq: input.id,
					},
				},
			})
			.pipe(Effect.orDie);
		if (!existingChat)
			return yield* declared.NotFoundError(chatNotFound(input.id));
		yield* requireWritableChat(existingChat, {
			activeOrganizationId: context.auth.session.activeOrganizationId,
			botUsable: chatBotUsable(existingChat, {
				userId: context.auth.user.id,
				zedToken: readRevision(context),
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
		if (input.config?.features !== undefined && existingChat.botId) {
			return yield* declared.BadRequestError(botFeaturesImmutable());
		}

		if (existingChat.kind === "assistant" && input.config !== undefined) {
			return yield* declared.BadRequestError(assistantConversationImmutable());
		}

		if (
			existingChat.botId &&
			(input.config === null ||
				MODEL_KEYS.some((key) => input.config?.[key] !== undefined))
		) {
			const setup = yield* findBotSetup({
				botId: existingChat.botId,
				organizationId: existingChat.organizationId,
			}).pipe(Effect.orDie);
			if (setup?.strength === "required") {
				return yield* declared.BadRequestError(
					new AppErrors.BadRequestError({
						reason: "CHAT_MODEL_REQUIRED_BY_BOT",
						message: "The bot requires its model and generation settings.",
					}),
				);
			}
		}

		const configPatch =
			input.config == null
				? input.config
				: Object.fromEntries(
						Object.entries(input.config).filter(
							([, value]) => value !== undefined,
						),
					);

		const mergedConfig =
			configPatch === undefined
				? undefined
				: configPatch === null
					? null
					: (() => {
							const nextConfig = {
								...(existingChat.config ?? {}),
							} as Record<string, unknown>;

							for (const [key, value] of Object.entries(configPatch)) {
								if (value === null) {
									delete nextConfig[key];
									continue;
								}
								nextConfig[key] = value;
							}

							return nextConfig;
						})();

		if (
			input.config != null &&
			(input.config.providerId !== undefined ||
				input.config.modelId !== undefined)
		) {
			yield* checkChatModel({
				providerId:
					input.config.providerId === undefined
						? existingChat.config?.providerId
						: input.config.providerId,
				modelId:
					input.config.modelId === undefined
						? existingChat.config?.modelId
						: input.config.modelId,
				organizationId: existingChat.organizationId,
			}).pipe(
				Effect.catchTags(
					Struct.pick(declared, [
						"BadRequestError",
						"NotFoundError",
					]),
					Effect.die,
				),
			);
		}

		// Only a new max tokens is checked; a model switch keeps it and the turn caps it.
		if (input.config?.maxTokens != null) {
			yield* checkMaxTokens({
				modelId:
					input.config.modelId === undefined
						? existingChat.config?.modelId
						: input.config.modelId,
				maxTokens: input.config.maxTokens,
				organizationId: existingChat.organizationId,
			}).pipe(
				Effect.catchTags(
					Struct.pick(declared, [
						"BadRequestError",
					]),
					Effect.die,
				),
			);
		}

		const [updatedChat] = yield* db
			.update(dbSchema.chat)
			.set({
				updatedAt: new Date(),
				title: input.title,
				...(mergedConfig !== undefined && {
					config: mergedConfig,
				}),
			})
			.where(eq(dbSchema.chat.id, input.id))
			.returning()
			.pipe(Effect.orDie);
		if (!updatedChat)
			return yield* declared.NotFoundError(chatNotFound(input.id));

		return {
			data: updatedChat,
		};
	});

const pinChat = authed.chat.pin
	.use(
		requireEntityPermission("chat", "edit", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, errors }) {
		const declared = declaredErrors(errors);
		const db = yield* DB;
		const [existing] = yield* db
			.select({
				kind: dbSchema.chat.kind,
			})
			.from(dbSchema.chat)
			.where(eq(dbSchema.chat.id, input.id))
			.pipe(Effect.orDie);

		if (existing?.kind === "assistant") {
			return yield* declared.BadRequestError(assistantConversationImmutable());
		}

		const [chat] = yield* db
			.update(dbSchema.chat)
			.set({
				pinnedAt: input.pinned ? new Date() : null,
			})
			.where(eq(dbSchema.chat.id, input.id))
			.returning()
			.pipe(Effect.orDie);
		if (!chat) return yield* declared.NotFoundError(chatNotFound(input.id));

		return {
			data: chat,
		};
	});

const deleteChats = authed.chat.delete
	.use(
		checkManyPermissionMiddleware("chat").adaptInput(
			(input): CheckManyPermissionInputFor<"chat"> => ({
				entityIds: input.refs.map((ref) => ref.id),
				permission: "delete",
			}),
		),
	)
	.effect(function* ({ context }) {
		yield* writeRelationships(
			{
				organizationIds: [],
			},
			deleteChatsWhere(inArray(dbSchema.chat.id, context.allowedIds)),
		).pipe(Effect.orDie);

		return {
			success: true,
			message: "Chats deleted successfully",
		};
	});

const branchChat = authed.chat.branch
	.use(requireOrganization())
	.use(
		requireEntityPermission("chat", "read", {
			entityId: "chatId",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const declared = declaredErrors(errors);
		const db = yield* DB;

		const source = yield* db.query.chat
			.findFirst({
				where: {
					id: {
						eq: input.chatId,
					},
				},
			})
			.pipe(Effect.orDie);
		if (!source)
			return yield* declared.NotFoundError(chatNotFound(input.chatId));

		if (source.kind === "assistant") {
			return yield* declared.BadRequestError(assistantConversationImmutable());
		}
		yield* requireWritableChat(source, {
			activeOrganizationId: context.auth.session.activeOrganizationId,
			botUsable: chatBotUsable(source, {
				userId: context.auth.user.id,
				zedToken: readRevision(context, input),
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

		const message = yield* db.query.chatMessage
			.findFirst({
				where: {
					id: {
						eq: input.messageId,
					},
					chatId: {
						eq: input.chatId,
					},
				},
			})
			.pipe(Effect.orDie);
		if (!message)
			return yield* declared.NotFoundError(
				new AppErrors.NotFoundError({
					reason: "CHAT_MESSAGE_NOT_FOUND",
					id: input.messageId,
					message: "Chat message not found",
				}),
			);

		// A user message becomes the draft, so the branch ends before it.
		const isUserMessage = message.role === "user";
		const copiedPositions = isUserMessage
			? lt(dbSchema.chatMessage.position, message.position)
			: lte(dbSchema.chatMessage.position, message.position);

		const { result: chat } = yield* writeRelationships(
			{
				organizationIds: [],
			},
			Effect.gen(function* () {
				const chat = yield* insertChat({
					title: source.title,
					userId: context.auth.user.id,
					botId: source.botId,
					config: source.config,
					organizationId: source.organizationId,
					parentChatId: source.id,
					branchedFromMessageId: message.id,
				});

				const messages = closeCopiedToolParts(
					(yield* db
						.select()
						.from(dbSchema.chatMessage)
						.where(
							and(eq(dbSchema.chatMessage.chatId, source.id), copiedPositions),
						)
						.orderBy(asc(dbSchema.chatMessage.position))).filter(
						(message) => !isEmptyMessage(message),
					),
				);

				if (messages.length > 0) {
					yield* db.insert(dbSchema.chatMessage).values(
						messages.map((copied, position) => ({
							...copied,
							id: uuidv4() as ChatMessageId,
							chatId: chat.id,
							position,
						})),
					);
				}

				const blocks = yield* db
					.select()
					.from(dbSchema.chatBlock)
					.where(eq(dbSchema.chatBlock.chatId, source.id));

				if (blocks.length > 0) {
					yield* db.insert(dbSchema.chatBlock).values(
						blocks.map((block) => ({
							...block,
							chatId: chat.id,
						})),
					);
				}

				return chat;
			}),
		).pipe(
			Effect.catchTags(
				Struct.pick(declared, [
					"NotFoundError",
				]),
				Effect.die,
			),
		);

		return {
			data: chat,
			draft: isUserMessage
				? {
						text: readableChatMessageParts(message.parts)
							.flatMap((part) =>
								part.type === "text"
									? [
											part.text,
										]
									: [],
							)
							.join("\n\n"),
						attachments: message.attachments,
					}
				: null,
		};
	});

export const chatRouter = {
	list: listChats,
	history: listChatHistory,
	create: createChat,
	defaultModel: findDefaultModel,
	find: findChat,
	update: updateChat,
	pin: pinChat,
	delete: deleteChats,
	branch: branchChat,
};
