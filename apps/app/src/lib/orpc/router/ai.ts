import { DB } from "@orcai/db";
import { streamToEventIterator } from "@orpc/client";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { DrizzleReplyStore } from "@/lib/ai/turn/drizzle-reply-store";
import { continueTurn, keepUploads, startTurn } from "@/lib/ai/turn/turn";
import { ownUploads } from "@/lib/assets/own-uploads";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import { readRevision, recordZedToken } from "@/lib/authz/zed-token";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { definedErrorsOnly } from "@/lib/orpc/implementation/procedures";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";
import { requireEntityPermission } from "@/lib/orpc/middlewares/permission";

const requireChatEdit = requireEntityPermission("chat", "edit", {
	entityId: "chatId",
});

const aiChat = authed.ai.chat
	.use(requireOrganization())
	.use(requireChatEdit)
	.effect(function* ({ input, context, signal, errors }) {
		const stream = yield* startTurn({
			chatId: input.chatId,
			message: input.message,
			organizationId: context.auth.session.activeOrganizationId,
			user: {
				id: context.auth.user.id,
				name: context.auth.user.name,
				email: context.auth.user.email,
			},
			timeZone: input.timeZone,
			context,
			zedToken: input.zedToken,
			stop: signal,
		}).pipe(
			Effect.provide(DrizzleReplyStore),
			withPermissionsUnavailable,
			// The procedures a turn calls already failed with declared errors.
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"NotFoundError",
					"BadRequestError",
					"ForbiddenError",
					"UnavailableError",
					"QuotaDeniedError",
					"QuotaUnavailableError",
				]),
			),
			definedErrorsOnly,
		);

		return streamToEventIterator(stream);
	});

const aiContinue = authed.ai.continue
	.use(requireOrganization())
	.use(requireChatEdit)
	.effect(function* ({ input, context, signal, errors }) {
		const stream = yield* continueTurn({
			chatId: input.chatId,
			replyId: input.messageId,
			decisions: input.approvals,
			toolOutputs: input.toolOutputs,
			clientZedToken: input.zedToken,
			organizationId: context.auth.session.activeOrganizationId,
			user: {
				id: context.auth.user.id,
				name: context.auth.user.name,
				email: context.auth.user.email,
			},
			timeZone: input.timeZone,
			context,
			zedToken: input.zedToken,
			stop: signal,
		}).pipe(
			Effect.provide(DrizzleReplyStore),
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"NotFoundError",
					"BadRequestError",
					"ConflictError",
					"UnavailableError",
					"QuotaDeniedError",
					"QuotaUnavailableError",
				]),
			),
			definedErrorsOnly,
		);

		return streamToEventIterator(stream);
	});

const aiKeepUploads = authed.ai.keepUploads
	.use(requireOrganization())
	.use(requireChatEdit)
	.effect(function* ({ input, context, errors }) {
		const organizationId = context.auth.session.activeOrganizationId;
		const assets = yield* ownUploads(input.assetIds, {
			userId: context.auth.user.id,
			organizationId,
			zedToken: readRevision(context, input),
		}).pipe(permissionRead(errors));
		const data = yield* keepUploads({
			chatId: input.chatId,
			organizationId,
			user: {
				id: context.auth.user.id,
			},
			context,
			replyId: input.messageId,
			toolCallId: input.toolCallId,
			kept: {
				assets,
				zedToken: input.zedToken,
			},
		}).pipe(
			Effect.provide(DrizzleReplyStore),
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"NotFoundError",
					"BadRequestError",
					"ConflictError",
					"UnavailableError",
				]),
				Effect.die,
			),
		);

		return {
			data,
		};
	});

/**
 * A streamed turn's response is under way before its tools write, so the
 * stored reply's token reaches the cookie here, after the turn.
 */
const aiRecordTurnWrites = authed.ai.recordTurnWrites
	.use(
		requireEntityPermission("chat", "read", {
			entityId: "chatId",
		}),
	)
	.effect(function* ({ input }) {
		const db = yield* DB;
		const reply = yield* db.query.chatMessage
			.findFirst({
				columns: {
					metadata: true,
				},
				where: {
					id: input.messageId,
					chatId: input.chatId,
				},
			})
			.pipe(Effect.orDie);
		yield* recordZedToken(reply?.metadata?.zedToken);

		return {
			success: true,
		};
	});

export const aiRouter = {
	chat: aiChat,
	continue: aiContinue,
	keepUploads: aiKeepUploads,
	recordTurnWrites: aiRecordTurnWrites,
};
