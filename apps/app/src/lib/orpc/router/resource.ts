import type { BlockId, OrganizationId, UserId } from "@orcai/core";
import { DB, dbSchema, uniqueViolationConstraint } from "@orcai/db";
import type {
	AccessAncestor,
	ResourceGrant as ResourceGrantView,
	ResourceIdentity,
	ResourcePrincipal,
} from "@orcai/schema";
import {
	ALL_MEMBERS_GROUP_SYSTEM_KEY,
	groupIdSchema,
	RESOURCE_GRANT_ORIGIN,
	userIdSchema,
} from "@orcai/schema";
import type { ReadRevision } from "@orcai/spice-db";
import {
	and,
	asc,
	count,
	countDistinct,
	desc,
	eq,
	ilike,
	inArray,
	isNull,
	notInArray,
} from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import {
	activeGrants,
	grantResourceAccess,
	revokeResourceAccess,
} from "@/lib/access/resource-access";
import { readableIds } from "@/lib/authz/content-access";
import {
	canSeeEmailIn,
	canSeeEmailOn,
	visibleUserColumns,
	visibleUserSearch,
} from "@/lib/authz/email-visibility";
import { visibleGroupScope } from "@/lib/authz/group-visibility";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import { requireAdministersIn } from "@/lib/authz/resource-authority";
import { scopedResourceRef } from "@/lib/authz/scoped-resource-id";
import { readRevision } from "@/lib/authz/zed-token";
import { listingImpact, setListing } from "@/lib/catalogue/listing";
import * as AppErrors from "@/lib/effect/utils/errors";
import { libraryAccess } from "@/lib/library/library-access";
import { authed } from "@/lib/orpc/implementation/authed";
import {
	type DeclaredErrorConstructors,
	declaredErrors,
} from "@/lib/orpc/implementation/declared-errors";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";
import { requireResourceAccess } from "@/lib/orpc/middlewares/permission";
import { handOverItem, itemReceivers } from "@/lib/ownership/ownership";
import { readableResources } from "@/lib/resources/readable";
import { recentResources } from "@/lib/resources/recents";
import { literalSearch } from "@/lib/utils/literal-search";

type GroupPrincipal = Extract<
	ResourcePrincipal,
	{
		type: "group";
	}
>;

const grantOriginForGroup = (
	params: Pick<GroupPrincipal, "kind" | "systemKey">,
) =>
	params.kind === "system" && params.systemKey === ALL_MEMBERS_GROUP_SYSTEM_KEY
		? RESOURCE_GRANT_ORIGIN.DIRECT_GROUP_ALL_MEMBERS
		: RESOURCE_GRANT_ORIGIN.DIRECT_GROUP;

type ActiveGrant = typeof dbSchema.resourceGrant.$inferSelect;
type AncestorRef = AccessAncestor extends infer Ancestor
	? Ancestor extends AccessAncestor
		? Omit<Ancestor, "name" | "blockType">
		: never
	: never;

const splitPrincipalIds = (
	principals: readonly {
		principalType: string;
		principalId: string;
	}[],
) => ({
	userIds: userIdSchema
		.array()
		.parse(
			principals
				.filter((principal) => principal.principalType === "user")
				.map((principal) => principal.principalId),
		),
	groupIds: groupIdSchema
		.array()
		.parse(
			principals
				.filter((principal) => principal.principalType === "group")
				.map((principal) => principal.principalId),
		),
});

/** Attaches the principal and origin to grant rows; rows whose principal is gone are dropped. */
const hydrateGrants = (params: {
	grants: ActiveGrant[];
	resource: ResourceIdentity;
	userId: UserId;
	zedToken?: ReadRevision;
}) =>
	Effect.gen(function* () {
		if (params.grants.length === 0) {
			return [] as ResourceGrantView[];
		}

		const db = yield* DB;
		const canSeeEmail = yield* canSeeEmailOn(params);
		const { userIds, groupIds } = splitPrincipalIds(params.grants);

		const users =
			userIds.length > 0
				? yield* db
						.select(visibleUserColumns(canSeeEmail))
						.from(dbSchema.user)
						.where(inArray(dbSchema.user.id, userIds))
				: [];
		const groups =
			groupIds.length > 0
				? yield* db
						.select({
							id: dbSchema.group.id,
							name: dbSchema.group.name,
							description: dbSchema.group.description,
							kind: dbSchema.group.kind,
							systemKey: dbSchema.group.systemKey,
							organizationId: dbSchema.group.organizationId,
						})
						.from(dbSchema.group)
						.where(
							and(
								inArray(dbSchema.group.id, groupIds),
								isNull(dbSchema.group.deletedAt),
							),
						)
				: [];

		const userById = new Map(
			users.map((user) => [
				String(user.id),
				user,
			]),
		);
		const groupById = new Map(
			groups.map((group) => [
				String(group.id),
				group,
			]),
		);

		const data: ResourceGrantView[] = [];
		for (const grant of params.grants) {
			const resourceIdentity = scopedResourceRef(grant);

			if (grant.principalType === "user") {
				const principal = userById.get(String(grant.principalId));
				if (principal) {
					data.push({
						...grant,
						...resourceIdentity,
						principal: {
							type: "user",
							...principal,
						},
						origin: RESOURCE_GRANT_ORIGIN.DIRECT_USER,
					});
				}
				continue;
			}

			const principal = groupById.get(String(grant.principalId));
			if (principal) {
				data.push({
					...grant,
					...resourceIdentity,
					principal: {
						type: "group",
						...principal,
					},
					origin: grantOriginForGroup(principal),
				});
			}
		}

		return data;
	});

/** Ancestors named in the summary; the rest are only counted. */
const ANCESTOR_NAME_LIMIT = 25;

/**
 * The bots and blocks whose grants cascade onto this resource. `block.read`
 * includes `bot->read` and `asset.read` includes `block->read`.
 */
const collectAncestors = (resource: ResourceIdentity) =>
	Effect.gen(function* () {
		const db = yield* DB;

		const botsAbove = (blockIds: BlockId[]) =>
			blockIds.length === 0
				? Effect.succeed([] as AncestorRef[])
				: db
						.selectDistinct({
							botId: dbSchema.botBlock.botId,
						})
						.from(dbSchema.botBlock)
						.where(inArray(dbSchema.botBlock.blockId, blockIds))
						.pipe(
							Effect.map((rows) =>
								rows.map(
									(row): AncestorRef => ({
										resourceType: "bot",
										resourceId: row.botId,
									}),
								),
							),
						);

		switch (resource.resourceType) {
			case "bot":
				return [] as AncestorRef[];
			case "block":
				return yield* botsAbove([
					resource.resourceId,
				]);
			case "asset": {
				const blockIds = (yield* db
					.select({
						blockId: dbSchema.blockAsset.blockId,
					})
					.from(dbSchema.blockAsset)
					.where(eq(dbSchema.blockAsset.assetId, resource.resourceId))).map(
					(row) => row.blockId,
				);
				const blocks = blockIds.map(
					(resourceId): AncestorRef => ({
						resourceType: "block",
						resourceId,
					}),
				);
				return [
					...blocks,
					...(yield* botsAbove(blockIds)),
				];
			}
		}
	});

const getInheritedAccess = authed.resource.inheritedAccess
	.use(requireOrganization())
	.use(requireResourceAccess("manage_access"))
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const ancestors = yield* collectAncestors(input).pipe(Effect.orDie);
		const botIds = ancestors.flatMap((ancestor) =>
			ancestor.resourceType === "bot"
				? [
						ancestor.resourceId,
					]
				: [],
		);
		const blockIds = ancestors.flatMap((ancestor) =>
			ancestor.resourceType === "block"
				? [
						ancestor.resourceId,
					]
				: [],
		);

		if (ancestors.length === 0) {
			return {
				data: {
					ancestors: [],
					botCount: 0,
					blockCount: 0,
					hiddenAncestorCount: 0,
					groupCount: 0,
					userCount: 0,
					throughPublic: false,
				},
			};
		}

		const ancestorIds = ancestors.map((ancestor) =>
			String(ancestor.resourceId),
		);
		const ancestorTypes = [
			...new Set(ancestors.map((ancestor) => ancestor.resourceType)),
		];
		const grants = yield* db
			.select({
				principalType: dbSchema.resourceGrant.principalType,
				principalId: dbSchema.resourceGrant.principalId,
			})
			.from(dbSchema.resourceGrant)
			.where(
				and(
					inArray(dbSchema.resourceGrant.resourceType, ancestorTypes),
					inArray(dbSchema.resourceGrant.resourceId, ancestorIds),
					isNull(dbSchema.resourceGrant.revokedAt),
				),
			)
			.pipe(Effect.orDie);
		const { userIds, groupIds } = splitPrincipalIds(grants);

		const publicAncestors = yield* db
			.select({
				resourceId: dbSchema.resourceVisibility.resourceId,
			})
			.from(dbSchema.resourceVisibility)
			.where(
				and(
					inArray(dbSchema.resourceVisibility.resourceType, ancestorTypes),
					inArray(dbSchema.resourceVisibility.resourceId, ancestorIds),
					eq(dbSchema.resourceVisibility.visibility, "public"),
				),
			)
			.pipe(Effect.orDie);

		const reader = {
			userId: context.auth.user.id,
			zedToken: readRevision(context, input),
		};
		const [readableBots, readableBlocks] = yield* Effect.all(
			[
				readableIds("bot", botIds, reader),
				readableIds("block", blockIds, reader),
			],
			{
				concurrency: "unbounded",
			},
		).pipe(permissionRead(errors));
		const visibleBotIds = botIds.filter((id) => readableBots.has(id));
		const visibleBlockIds = blockIds.filter((id) => readableBlocks.has(id));

		const [botRows, blockRows] = yield* Effect.all([
			visibleBotIds.length > 0
				? db
						.select({
							id: dbSchema.bot.id,
							name: dbSchema.bot.name,
						})
						.from(dbSchema.bot)
						.where(inArray(dbSchema.bot.id, visibleBotIds))
				: Effect.succeed([]),
			visibleBlockIds.length > 0
				? db
						.select({
							id: dbSchema.block.id,
							name: dbSchema.block.name,
							type: dbSchema.block.type,
						})
						.from(dbSchema.block)
						.where(inArray(dbSchema.block.id, visibleBlockIds))
				: Effect.succeed([]),
		]).pipe(Effect.orDie);

		const named: AccessAncestor[] = [
			...botRows.map((row) => ({
				resourceType: "bot" as const,
				resourceId: row.id,
				name: row.name,
			})),
			...blockRows.map((row) => ({
				resourceType: "block" as const,
				resourceId: row.id,
				name: row.name,
				blockType: row.type,
			})),
		];

		return {
			data: {
				ancestors: named.slice(0, ANCESTOR_NAME_LIMIT),
				botCount: botIds.length,
				blockCount: blockIds.length,
				hiddenAncestorCount: ancestors.length - named.length,
				groupCount: new Set(groupIds).size,
				userCount: new Set(userIds).size,
				throughPublic: publicAncestors.length > 0,
			},
		};
	});

/** Sharing a resource in the active organisation: see {@link administersIn}. */
const requireSharing = (
	input: ResourceIdentity,
	context: {
		auth: {
			user: {
				id: UserId;
			};
			session: {
				activeOrganizationId: OrganizationId;
			};
		};
		meta?: {
			zedToken?: string;
		};
	},
	errors: DeclaredErrorConstructors,
) =>
	requireAdministersIn({
		resource: scopedResourceRef(input),
		organizationId: context.auth.session.activeOrganizationId,
		homePermission: "manage_access",
		actor: {
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		},
	}).pipe(
		withPermissionsUnavailable,
		Effect.catchTags(
			Struct.pick(declaredErrors(errors), [
				"ForbiddenError",
				"UnavailableError",
			]),
			Effect.die,
		),
	);

const listResourceGrants = authed.resource.listGrants
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		yield* requireSharing(input, context, errors);
		const grants = yield* activeGrants(
			input,
			context.auth.session.activeOrganizationId,
		).pipe(Effect.orDie);
		const data = yield* hydrateGrants({
			grants,
			resource: input,
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		}).pipe(permissionRead(errors));

		return {
			data,
			rowCount: data.length,
		};
	});

/**
 * Grants are issued in the active organisation, so only its principals can receive one.
 * Pages run over users by name, then groups with system groups first.
 */
const listResourcePrincipals = authed.resource.listPrincipals
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		yield* requireSharing(input, context, errors);
		const db = yield* DB;
		const orgIds = [
			context.auth.session.activeOrganizationId,
		];
		const canSeeEmail = yield* canSeeEmailIn({
			organizationIds: orgIds,
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		}).pipe(permissionRead(errors));
		const query = input.query?.trim();
		const searchLike = query ? literalSearch(query) : undefined;
		const wantsUsers = !input.principalType || input.principalType === "user";
		const wantsGroups = !input.principalType || input.principalType === "group";
		const offset = input.pageIndex * input.pageSize;

		const granted = input.excludeGranted
			? yield* db
					.select({
						principalType: dbSchema.resourceGrant.principalType,
						principalId: dbSchema.resourceGrant.principalId,
					})
					.from(dbSchema.resourceGrant)
					.where(
						and(
							eq(dbSchema.resourceGrant.resourceType, input.resourceType),
							eq(dbSchema.resourceGrant.resourceId, input.resourceId),
							isNull(dbSchema.resourceGrant.revokedAt),
						),
					)
					.pipe(Effect.orDie)
			: [];
		const { userIds: grantedUserIds, groupIds: grantedGroupIds } =
			splitPrincipalIds(granted);

		const userScope = and(
			inArray(dbSchema.member.organizationId, orgIds),
			grantedUserIds.length > 0
				? notInArray(dbSchema.user.id, grantedUserIds)
				: undefined,
			visibleUserSearch({
				pattern: searchLike,
				canSeeEmail,
			}),
		);
		const [userCount] = wantsUsers
			? yield* db
					.select({
						count: countDistinct(dbSchema.user.id),
					})
					.from(dbSchema.member)
					.innerJoin(
						dbSchema.user,
						eq(dbSchema.user.id, dbSchema.member.userId),
					)
					.where(userScope)
					.pipe(Effect.orDie)
			: [];
		const userTotal = userCount?.count ?? 0;
		const users =
			offset < userTotal
				? yield* db
						.selectDistinct(visibleUserColumns(canSeeEmail))
						.from(dbSchema.member)
						.innerJoin(
							dbSchema.user,
							eq(dbSchema.user.id, dbSchema.member.userId),
						)
						.where(userScope)
						.orderBy(asc(dbSchema.user.name), asc(dbSchema.user.id))
						.limit(input.pageSize)
						.offset(offset)
						.pipe(Effect.orDie)
				: [];

		const groupScope = wantsGroups
			? and(
					yield* visibleGroupScope({
						organizationIds: orgIds,
						userId: context.auth.user.id,
						zedToken: readRevision(context),
					}).pipe(permissionRead(errors)),
					isNull(dbSchema.group.deletedAt),
					grantedGroupIds.length > 0
						? notInArray(dbSchema.group.id, grantedGroupIds)
						: undefined,
					searchLike ? ilike(dbSchema.group.name, searchLike) : undefined,
				)
			: undefined;
		const [groupCount] = groupScope
			? yield* db
					.select({
						count: count(),
					})
					.from(dbSchema.group)
					.where(groupScope)
					.pipe(Effect.orDie)
			: [];
		const groupSlots = input.pageSize - users.length;
		const groups =
			groupScope && groupSlots > 0
				? yield* db
						.select({
							id: dbSchema.group.id,
							name: dbSchema.group.name,
							description: dbSchema.group.description,
							kind: dbSchema.group.kind,
							systemKey: dbSchema.group.systemKey,
							organizationId: dbSchema.group.organizationId,
						})
						.from(dbSchema.group)
						.where(groupScope)
						.orderBy(
							desc(dbSchema.group.kind),
							asc(dbSchema.group.name),
							asc(dbSchema.group.id),
						)
						.limit(groupSlots)
						.offset(Math.max(0, offset - userTotal))
						.pipe(Effect.orDie)
				: [];

		const principals: ResourcePrincipal[] = [
			...users.map((user) => ({
				type: "user" as const,
				...user,
			})),
			...groups.map((group) => ({
				type: "group" as const,
				...group,
			})),
		];

		return {
			data: principals,
			rowCount: userTotal + (groupCount?.count ?? 0),
		};
	});

/** The request names a principal twice. */
const failOnRepeatedPrincipal = <A, E, R>(grant: Effect.Effect<A, E, R>) =>
	grant.pipe(
		Effect.catchIf(
			(error) =>
				uniqueViolationConstraint(error) ===
				"resource_grant_active_principal_unique",
			(cause) =>
				Effect.fail(
					new AppErrors.ConflictError({
						reason: "ALREADY_EXISTS",
						message: "The grant names a principal twice.",
						cause,
					}),
				),
		),
	);

const grantAccess = authed.resource.grant
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const { grants, zedToken } = yield* grantResourceAccess({
			resource: input,
			organizationId: context.auth.session.activeOrganizationId,
			principals: input.principals,
			role: input.role,
			actor: {
				userId: context.auth.user.id,
				zedToken: readRevision(context),
			},
		}).pipe(
			failOnRepeatedPrincipal,
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"BadRequestError",
					"ConflictError",
					"ForbiddenError",
					"NotFoundError",
					"UnavailableError",
				]),
				Effect.die,
			),
		);
		const data = yield* hydrateGrants({
			grants,
			resource: input,
			userId: context.auth.user.id,
			zedToken: zedToken ?? readRevision(context),
		}).pipe(permissionRead(errors));

		return {
			data,
			rowCount: data.length,
		};
	});

const revokeAccess = authed.resource.revoke
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const revoked = yield* revokeResourceAccess({
			resource: input,
			organizationId: context.auth.session.activeOrganizationId,
			principal: input,
			actor: {
				userId: context.auth.user.id,
				zedToken: readRevision(context),
			},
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
		);

		return {
			success: true,
			message:
				revoked === 0
					? "No active grant to revoke"
					: "Access revoked successfully",
		};
	});

const getResourceVisibility = authed.resource.getVisibility
	.use(requireResourceAccess("read"))
	.effect(function* ({ input }) {
		const db = yield* DB;

		const [existing] = yield* db
			.select()
			.from(dbSchema.resourceVisibility)
			.where(
				and(
					eq(dbSchema.resourceVisibility.resourceType, input.resourceType),
					eq(dbSchema.resourceVisibility.resourceId, input.resourceId),
				),
			)
			.limit(1)
			.pipe(Effect.orDie);

		return {
			data: {
				resourceType: input.resourceType,
				resourceId: input.resourceId,
				visibility: existing?.visibility ?? "private",
			},
		};
	});

const setVisibility = authed.resource.setVisibility
	.use(requireResourceAccess("manage_access"))
	.effect(function* ({ input, context, errors }) {
		const data = yield* setListing({
			resource: scopedResourceRef(input),
			visibility: input.visibility,
			listBlockIds: input.listBlockIds,
			actor: {
				userId: context.auth.user.id,
				zedToken: readRevision(context),
			},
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
		);

		return {
			data,
		};
	});

const getListingImpact = authed.resource.listingImpact
	.use(requireResourceAccess("manage_access"))
	.effect(function* ({ input, context, errors }) {
		return {
			data: yield* listingImpact(scopedResourceRef(input), {
				userId: context.auth.user.id,
				zedToken: readRevision(context),
			}).pipe(permissionRead(errors)),
		};
	});

const findManyResources = authed.resource.findMany
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const data = yield* readableResources({
			resources: input.resources,
			userId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
			zedToken: readRevision(context, input),
		}).pipe(permissionRead(errors));

		return {
			data,
			rowCount: data.length,
		};
	});

const listRecentResources = authed.resource.listRecent
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const access = yield* libraryAccess({
			userId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
			zedToken: readRevision(context, input),
		});
		const data = yield* recentResources(access, input.limit).pipe(
			permissionRead(errors),
		);

		return {
			data,
			rowCount: data.length,
		};
	});

const listReceivers = authed.resource.receivers
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const data = yield* itemReceivers({
			resource: input,
			actorId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
			search: input.search,
			zedToken: readRevision(context, input),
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
			data,
			rowCount: data.length,
		};
	});

const handOver = authed.resource.handOver
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		yield* handOverItem({
			resource: input,
			actorId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
			receiverId: input.receiverId,
		}).pipe(
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"BadRequestError",
					"ForbiddenError",
					"NotFoundError",
				]),
				Effect.die,
			),
		);
		return {
			success: true,
			message: "Handed over",
		};
	});

export const resourceRouter = {
	findMany: findManyResources,
	listGrants: listResourceGrants,
	inheritedAccess: getInheritedAccess,
	listPrincipals: listResourcePrincipals,
	listRecent: listRecentResources,
	grant: grantAccess,
	revoke: revokeAccess,
	getVisibility: getResourceVisibility,
	listingImpact: getListingImpact,
	setVisibility,
	receivers: listReceivers,
	handOver,
};
