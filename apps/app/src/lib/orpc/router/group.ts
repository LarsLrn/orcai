import {
	buildOrderBy,
	DB,
	dbSchema,
	pageOf,
	type SortExpression,
} from "@orcai/db";
import {
	ALL_MEMBERS_GROUP_SYSTEM_KEY,
	type GroupMemberSortKey,
	type GroupSortKey,
} from "@orcai/schema";
import {
	and,
	asc,
	desc,
	eq,
	getColumns,
	ilike,
	isNull,
	notExists,
	sql,
} from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import {
	canSeeEmailIn,
	visibleUserColumns,
	visibleUserSearch,
} from "@/lib/authz/email-visibility";
import { visibleGroupScope } from "@/lib/authz/group-visibility";
import { readRevision } from "@/lib/authz/zed-token";
import * as AppErrors from "@/lib/effect/utils/errors";
import {
	addGroupMembers,
	createGroup,
	deleteGroups,
	findOrganizationGroup,
	groupMemberCount,
	removeGroupMembers,
	updateGroup,
} from "@/lib/groups/group-lifecycle";
import { authed } from "@/lib/orpc/implementation/authed";
import {
	type DeclaredErrorConstructors,
	declaredErrors,
} from "@/lib/orpc/implementation/declared-errors";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";
import { literalSearch } from "@/lib/utils/literal-search";

/** What the domain error tags of a group change answer; the rest dies. */
const groupChangeErrors = (errors: DeclaredErrorConstructors) =>
	Struct.pick(declaredErrors(errors), [
		"NotFoundError",
		"BadRequestError",
	]);

const listGroups = authed.group.list
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const organizationId = context.auth.session.activeOrganizationId;

		const scope = yield* visibleGroupScope({
			organizationIds: [
				organizationId,
			],
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		}).pipe(permissionRead(errors));

		const queryLike = input.filters?.search
			? literalSearch(input.filters.search.trim())
			: undefined;

		const whereClause = and(
			scope,
			isNull(dbSchema.group.deletedAt),
			queryLike ? ilike(dbSchema.group.name, queryLike) : undefined,
		);

		const orderBy = buildOrderBy({
			sort: input.sort,
			allowlist: {
				name: dbSchema.group.name,
				kind: dbSchema.group.kind,
				memberCount: groupMemberCount,
				createdAt: dbSchema.group.createdAt,
				updatedAt: dbSchema.group.updatedAt,
			} satisfies Record<GroupSortKey, SortExpression>,
			defaultOrder: [
				desc(dbSchema.group.createdAt),
			],
			tieBreaker: {
				id: "id",
				expression: dbSchema.group.id,
			},
		});

		return yield* pageOf(
			db
				.select({
					...getColumns(dbSchema.group),
					memberCount: groupMemberCount,
				})
				.from(dbSchema.group)
				.where(whereClause),
			input,
			orderBy,
		).pipe(Effect.orDie);
	});

const findGroup = authed.group.find
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const organizationId = context.auth.session.activeOrganizationId;

		const scope = yield* visibleGroupScope({
			organizationIds: [
				organizationId,
			],
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		}).pipe(permissionRead(errors));

		const [group] = yield* db
			.select()
			.from(dbSchema.group)
			.where(
				and(
					eq(dbSchema.group.id, input.id),
					scope,
					isNull(dbSchema.group.deletedAt),
				),
			)
			.limit(1)
			.pipe(Effect.orDie);

		if (!group) {
			return yield* declaredErrors(errors).NotFoundError(
				new AppErrors.NotFoundError({
					reason: "GROUP_NOT_FOUND",
					message: "Group not found",
				}),
			);
		}

		return {
			data: group,
		};
	});

const createGroupProcedure = authed.group.create
	.use(requireOrganization("manage_groups"))
	.effect(function* ({ input, context, errors }) {
		const created = yield* createGroup({
			organizationId: context.auth.session.activeOrganizationId,
			name: input.name,
			description: input.description,
			actorId: context.auth.user.id,
		}).pipe(
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"ConflictError",
				]),
				Effect.die,
			),
		);

		return {
			data: created,
		};
	});

const updateGroupProcedure = authed.group.update
	.use(requireOrganization("manage_groups"))
	.effect(function* ({ input, context, errors }) {
		const updated = yield* updateGroup({
			groupId: input.id,
			organizationId: context.auth.session.activeOrganizationId,
			name: input.name,
			description: input.description,
		}).pipe(
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"NotFoundError",
					"BadRequestError",
					"ConflictError",
				]),
				Effect.die,
			),
		);

		return {
			data: updated,
		};
	});

const deleteGroupsProcedure = authed.group.delete
	.use(requireOrganization("manage_groups"))
	.effect(function* ({ input, context, errors }) {
		yield* deleteGroups({
			organizationId: context.auth.session.activeOrganizationId,
			groupIds: input.refs.map((ref) => ref.id),
		}).pipe(Effect.catchTags(groupChangeErrors(errors), Effect.die));

		return {
			success: true,
			message: "Groups deleted successfully",
		};
	});

const listGroupMembers = authed.group.listMembers
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const organizationId = context.auth.session.activeOrganizationId;

		const scope = yield* visibleGroupScope({
			organizationIds: [
				organizationId,
			],
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		}).pipe(permissionRead(errors));

		const [group] = yield* db
			.select({
				id: dbSchema.group.id,
				organizationId: dbSchema.group.organizationId,
				kind: dbSchema.group.kind,
				systemKey: dbSchema.group.systemKey,
			})
			.from(dbSchema.group)
			.where(
				and(
					eq(dbSchema.group.id, input.groupId),
					scope,
					isNull(dbSchema.group.deletedAt),
				),
			)
			.limit(1)
			.pipe(Effect.orDie);

		if (!group) {
			return yield* declaredErrors(errors).NotFoundError(
				new AppErrors.NotFoundError({
					reason: "GROUP_NOT_FOUND",
					message: "Group not found",
				}),
			);
		}

		const canSeeEmail = yield* canSeeEmailIn({
			organizationIds: [
				organizationId,
			],
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		}).pipe(permissionRead(errors));
		const searchClause = visibleUserSearch({
			pattern: input.query ? literalSearch(input.query.trim()) : undefined,
			canSeeEmail,
		});
		const orderBy = buildOrderBy({
			sort: input.sort,
			allowlist: {
				name: dbSchema.user.name,
			} satisfies Record<GroupMemberSortKey, SortExpression>,
			defaultOrder: [
				asc(dbSchema.user.name),
			],
			tieBreaker: {
				id: "id",
				expression: dbSchema.user.id,
			},
		});

		if (
			group.kind === "system" &&
			group.systemKey === ALL_MEMBERS_GROUP_SYSTEM_KEY
		) {
			const whereClause = and(
				eq(dbSchema.member.organizationId, organizationId),
				searchClause,
			);

			const { data, rowCount } = yield* pageOf(
				db
					.select({
						user: visibleUserColumns(canSeeEmail),
					})
					.from(dbSchema.member)
					.innerJoin(
						dbSchema.user,
						eq(dbSchema.user.id, dbSchema.member.userId),
					)
					.where(whereClause),
				input,
				orderBy,
			).pipe(Effect.orDie);

			return {
				data: data.map((row) => ({
					user: row.user,
					source: "implicit" as const,
					addedAt: null,
					addedBy: null,
				})),
				rowCount,
			};
		}

		const whereClause = and(
			eq(dbSchema.groupMember.groupId, group.id),
			isNull(dbSchema.groupMember.removedAt),
			searchClause,
		);

		const { data, rowCount } = yield* pageOf(
			db
				.select({
					user: visibleUserColumns(canSeeEmail),
					addedAt: dbSchema.groupMember.createdAt,
					addedBy: dbSchema.groupMember.addedBy,
				})
				.from(dbSchema.groupMember)
				.innerJoin(
					dbSchema.user,
					eq(dbSchema.user.id, dbSchema.groupMember.userId),
				)
				.where(whereClause),
			input,
			orderBy,
		).pipe(Effect.orDie);

		return {
			data: data.map((row) => ({
				user: row.user,
				source: "explicit" as const,
				addedAt: row.addedAt,
				addedBy: row.addedBy,
			})),
			rowCount,
		};
	});

const listGroupCandidates = authed.group.listCandidates
	.use(requireOrganization("manage_groups"))
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const organizationId = context.auth.session.activeOrganizationId;

		const group = yield* findOrganizationGroup({
			groupId: input.groupId,
			organizationId,
		}).pipe(
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"NotFoundError",
				]),
				Effect.die,
			),
		);

		if (group.kind === "system") {
			return {
				data: [],
				rowCount: 0,
			};
		}

		const canSeeEmail = yield* canSeeEmailIn({
			organizationIds: [
				organizationId,
			],
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		}).pipe(permissionRead(errors));

		const data = yield* db
			.select(visibleUserColumns(canSeeEmail))
			.from(dbSchema.member)
			.innerJoin(dbSchema.user, eq(dbSchema.user.id, dbSchema.member.userId))
			.where(
				and(
					eq(dbSchema.member.organizationId, organizationId),
					notExists(
						db
							.select({
								one: sql`1`,
							})
							.from(dbSchema.groupMember)
							.where(
								and(
									eq(dbSchema.groupMember.groupId, group.id),
									eq(dbSchema.groupMember.userId, dbSchema.user.id),
									isNull(dbSchema.groupMember.removedAt),
								),
							),
					),
					visibleUserSearch({
						pattern: input.query
							? literalSearch(input.query.trim())
							: undefined,
						canSeeEmail,
					}),
				),
			)
			.orderBy(dbSchema.user.name)
			.limit(input.limit)
			.pipe(Effect.orDie);

		return {
			data,
			rowCount: data.length,
		};
	});

const addMembers = authed.group.addMembers
	.use(requireOrganization("manage_groups"))
	.effect(function* ({ input, context, errors }) {
		yield* addGroupMembers({
			groupId: input.groupId,
			organizationId: context.auth.session.activeOrganizationId,
			userIds: input.userIds,
			actorId: context.auth.user.id,
		}).pipe(Effect.catchTags(groupChangeErrors(errors), Effect.die));

		return {
			success: true,
			message: "Group members updated successfully",
		};
	});

const removeMembers = authed.group.removeMembers
	.use(requireOrganization("manage_groups"))
	.effect(function* ({ input, context, errors }) {
		const removedUserIds = yield* removeGroupMembers({
			groupId: input.groupId,
			organizationId: context.auth.session.activeOrganizationId,
			userIds: input.userIds,
		}).pipe(Effect.catchTags(groupChangeErrors(errors), Effect.die));

		if (removedUserIds.length === 0) {
			return {
				success: true,
				message: "No active members to remove",
			};
		}

		return {
			success: true,
			message: "Group members removed successfully",
		};
	});

export const groupRouter = {
	list: listGroups,
	create: createGroupProcedure,
	find: findGroup,
	update: updateGroupProcedure,
	delete: deleteGroupsProcedure,
	listMembers: listGroupMembers,
	listCandidates: listGroupCandidates,
	addMembers,
	removeMembers,
};
