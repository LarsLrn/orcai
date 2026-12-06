import type { UserId } from "@orcai/core";
import {
	buildOrderBy,
	DB,
	dbSchema,
	pageOf,
	type SortExpression,
} from "@orcai/db";
import type { OrganizationMemberSortKey } from "@orcai/schema";
import { and, desc, eq, ilike, or } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { effectiveAccess } from "@/lib/access/effective-access";
import { canSeeEmailIn } from "@/lib/authz/email-visibility";
import { readRevision } from "@/lib/authz/zed-token";
import * as AppErrors from "@/lib/effect/utils/errors";
import {
	changeMemberRole,
	removeMembers,
} from "@/lib/organizations/organization-membership";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";
import { eligibleReceivers, ownedContent } from "@/lib/ownership/ownership";
import { literalSearch } from "@/lib/utils/literal-search";

/** Anyone may read their own membership; reading another's takes `manage_members`. */
const managesOthers = (
	input: {
		userId: UserId;
	},
	userId: UserId,
) => (input.userId === userId ? "read" : "manage_members");

/** What the members screens show; moderation details stay with instance admins. */
const memberUserColumns = {
	id: dbSchema.user.id,
	name: dbSchema.user.name,
	email: dbSchema.user.email,
	emailVerified: dbSchema.user.emailVerified,
	image: dbSchema.user.image,
	banned: dbSchema.user.banned,
	createdAt: dbSchema.user.createdAt,
	updatedAt: dbSchema.user.updatedAt,
	organizationRole: dbSchema.member.role,
};

const listOrganizationMembers = authed.organizationMember.list
	.use(requireOrganization("manage_members"))
	.effect(function* ({ input, context }) {
		const db = yield* DB;
		const organizationId = context.auth.session.activeOrganizationId;

		const search = input.filters?.search?.trim();
		const searchLike = search ? literalSearch(search) : undefined;
		const whereClause = and(
			eq(dbSchema.member.organizationId, organizationId),
			searchLike
				? or(
						ilike(dbSchema.user.name, searchLike),
						ilike(dbSchema.user.email, searchLike),
					)
				: undefined,
		);

		const orderBy = buildOrderBy({
			sort: input.sort,
			allowlist: {
				name: dbSchema.user.name,
				email: dbSchema.user.email,
				organizationRole: dbSchema.member.role,
				createdAt: dbSchema.user.createdAt,
			} satisfies Record<OrganizationMemberSortKey, SortExpression>,
			defaultOrder: [
				desc(dbSchema.user.createdAt),
			],
			tieBreaker: {
				id: "id",
				expression: dbSchema.user.id,
			},
		});

		return yield* pageOf(
			db
				.select(memberUserColumns)
				.from(dbSchema.member)
				.innerJoin(dbSchema.user, eq(dbSchema.user.id, dbSchema.member.userId))
				.where(whereClause),
			input,
			orderBy,
		).pipe(Effect.orDie);
	});

const findOrganizationMember = authed.organizationMember.find
	.use(requireOrganization(managesOthers))
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const organizationId = context.auth.session.activeOrganizationId;

		const [user] = yield* db
			.select(memberUserColumns)
			.from(dbSchema.member)
			.innerJoin(dbSchema.user, eq(dbSchema.user.id, dbSchema.member.userId))
			.where(
				and(
					eq(dbSchema.member.organizationId, organizationId),
					eq(dbSchema.user.id, input.userId),
				),
			)
			.limit(1)
			.pipe(Effect.orDie);
		if (!user) {
			return yield* declaredErrors(errors).NotFoundError(
				new AppErrors.NotFoundError({
					reason: "MEMBER_NOT_FOUND",
					message: "Member not found",
				}),
			);
		}

		return {
			data: user,
		};
	});

const listMemberAccess = authed.organizationMember.listAccess
	.use(requireOrganization(managesOthers))
	.effect(function* ({ input, context, errors }) {
		return yield* effectiveAccess({
			...input,
			organizationId: context.auth.session.activeOrganizationId,
			zedToken: readRevision(context, input),
		}).pipe(permissionRead(errors));
	});

const updateOrganizationMember = authed.organizationMember.update
	.use(requireOrganization("manage_members"))
	.effect(function* ({ input, context, errors }) {
		const { member, handedOver } = yield* changeMemberRole({
			organizationId: context.auth.session.activeOrganizationId,
			userId: input.userId,
			role: input.role,
			receiverId: input.receiverId,
			actor: {
				kind: "member",
				userId: context.auth.user.id,
			},
		}).pipe(
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"NotFoundError",
					"BadRequestError",
					"ForbiddenError",
				]),
				Effect.die,
			),
		);

		return {
			data: member,
			handedOver: handedOver ?? null,
		};
	});

const deleteOrganizationMembers = authed.organizationMember.delete
	.use(requireOrganization("manage_members"))
	.effect(function* ({ input, context, errors }) {
		const handedOver = yield* removeMembers({
			organizationId: context.auth.session.activeOrganizationId,
			userIds: input.refs.map((ref) => ref.userId),
			receiverId: input.receiverId,
			actor: {
				kind: "member",
				userId: context.auth.user.id,
			},
		}).pipe(
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"BadRequestError",
					"ForbiddenError",
				]),
				Effect.die,
			),
		);

		return {
			success: true,
			message: "Organization members deleted successfully",
			handedOver: handedOver ?? null,
		};
	});

const listOwnedContent = authed.organizationMember.ownedContent
	.use(requireOrganization("manage_members"))
	.effect(function* ({ input, context }) {
		const data = yield* ownedContent({
			userIds: input.userIds,
			organizationId: context.auth.session.activeOrganizationId,
			receiverDefault: {
				kind: "actor",
				actorId: context.auth.user.id,
			},
		}).pipe(Effect.orDie);
		return {
			data,
			rowCount: data.length,
		};
	});

const listReceivers = authed.organizationMember.receivers
	.use(requireOrganization("manage_members"))
	.effect(function* ({ input, context, errors }) {
		const organizationId = context.auth.session.activeOrganizationId;
		const data = yield* eligibleReceivers({
			organizationId,
			search: input.search,
			excluded: input.excluded,
			canSeeEmail: yield* canSeeEmailIn({
				organizationIds: [
					organizationId,
				],
				userId: context.auth.user.id,
				zedToken: readRevision(context, input),
			}).pipe(permissionRead(errors)),
		}).pipe(Effect.orDie);
		return {
			data,
			rowCount: data.length,
		};
	});

export const organizationMemberRouter = {
	list: listOrganizationMembers,
	find: findOrganizationMember,
	listAccess: listMemberAccess,
	update: updateOrganizationMember,
	delete: deleteOrganizationMembers,
	ownedContent: listOwnedContent,
	receivers: listReceivers,
};
