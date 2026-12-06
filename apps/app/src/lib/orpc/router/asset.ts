import type { OrganizationId } from "@orcai/core";
import {
	DB,
	dbSchema,
	homeOrganization,
	homeScopeOf,
	ownerColumns,
} from "@orcai/db";
import { admit, inActivityRun, prepareAssetAgain } from "@orcai/preparation";
import { UPLOAD_ROUTES } from "@orcai/s3";
import { fitMetadataToSourceType, metadataSchema } from "@orcai/schema";
import { checkEntityPermission } from "@orcai/spice-db";
import { and, eq, getColumns, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { listAssetTiles } from "@/lib/assets/asset-list";
import { createAssetsFromUploads } from "@/lib/assets/intake";
import { assetsMissingMetadata } from "@/lib/assets/metadata";
import { prepareAgainError } from "@/lib/assets/prepare-again";
import { permittedIds } from "@/lib/authz/content-access";
import { requireEligibleOwner } from "@/lib/authz/eligible-owner";
import { getEntityCapabilities } from "@/lib/authz/entity-capabilities";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import { writeRelationships } from "@/lib/authz/relationship-write";
import {
	deleteResourcesWithAuthorization,
	homeOrganizationId,
	writePermitted,
} from "@/lib/authz/resource-lifecycle";
import { readRevision } from "@/lib/authz/zed-token";
import * as AppErrors from "@/lib/effect/utils/errors";
import { libraryAccess } from "@/lib/library/library-access";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";
import { requireEntityAccess } from "@/lib/orpc/middlewares/permission";

const listAssets = authed.asset.list
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const reader = {
			userId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
			zedToken: readRevision(context, input),
		};
		return yield* listAssetTiles({
			input,
			reader,
			access: yield* libraryAccess(reader),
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
	});

const findAsset = authed.asset.find
	.use(requireOrganization())
	.use(
		requireEntityAccess("asset", "read", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;

		const [query] = yield* db
			.select({
				...getColumns(dbSchema.asset),
				organizationId: dbSchema.organization.id,
				utilityModelId: dbSchema.organization.utilityModelId,
				owner: ownerColumns,
			})
			.from(dbSchema.asset)
			.innerJoin(dbSchema.user, eq(dbSchema.user.id, dbSchema.asset.userId))
			.leftJoin(dbSchema.resourceScope, homeScopeOf("asset", dbSchema.asset.id))
			.leftJoin(
				dbSchema.organization,
				eq(dbSchema.organization.id, dbSchema.resourceScope.organizationId),
			)
			.where(eq(dbSchema.asset.id, input.id))
			.pipe(Effect.orDie);

		if (!query) {
			return yield* declaredErrors(errors).NotFoundError(
				new AppErrors.NotFoundError({
					reason: "ASSET_NOT_FOUND",
					message: "Asset not found",
				}),
			);
		}

		const { utilityModelId, organizationId, ...asset } = query;
		const zedToken = readRevision(context, input);
		// Readers from outside the organisation learn nothing about it.
		const readsOrganization =
			organizationId !== null &&
			(yield* checkEntityPermission({
				entityType: "organization",
				entityId: organizationId as OrganizationId,
				permission: "read",
				userId: context.auth.user.id,
				zedToken,
			}).pipe(permissionRead(errors)));
		return {
			data: {
				...asset,
				organizationId: readsOrganization ? organizationId : null,
				utilityModel: readsOrganization ? utilityModelId !== null : null,
				capabilities: yield* getEntityCapabilities({
					entityType: "asset",
					entityId: query.id,
					userId: context.auth.user.id,
					organizationId: context.auth.session.activeOrganizationId,
					zedToken,
				}).pipe(permissionRead(errors)),
			},
		};
	});

const saveAsset = authed.asset.save
	.use(
		requireEntityAccess("asset", "edit", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;

		// Under the row lock a generation applying meanwhile waits, and its
		// fields survive unless named here; the result fits its source type.
		const { result: asset } = yield* writePermitted(
			{
				resourceType: "asset",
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
				const [stored] = yield* db
					.select({
						metadata: dbSchema.asset.metadata,
					})
					.from(dbSchema.asset)
					.where(eq(dbSchema.asset.id, input.id))
					.for("update");
				const [saved] = yield* db
					.update(dbSchema.asset)
					.set({
						...(input.title !== undefined && {
							title: input.title,
						}),
						...(stored &&
							input.metadata !== undefined && {
								metadata: metadataSchema.parse(
									fitMetadataToSourceType({
										...stored.metadata,
										...input.metadata,
									}),
								),
							}),
						updatedAt: new Date(),
						...(input.metadataGeneration !== undefined && {
							metadataSuggestion: sql`case when ${dbSchema.asset.metadataGeneration} = ${input.metadataGeneration} then null else ${dbSchema.asset.metadataSuggestion} end`,
						}),
					})
					.where(eq(dbSchema.asset.id, input.id))
					.returning({
						...getColumns(dbSchema.asset),
					});
				return saved;
			}),
		).pipe(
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
			data: asset,
		};
	});

const addAssetToLibrary = authed.asset.addToLibrary
	.use(
		requireEntityAccess("asset", "edit", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const resource = {
			resourceType: "asset" as const,
			resourceId: input.id,
		};

		// A Library asset is new content, so its owner must still be able to own it.
		const { result: asset } = yield* writePermitted(
			{
				resourceType: "asset",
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
				const [owner] = yield* db
					.select({
						userId: dbSchema.asset.userId,
					})
					.from(dbSchema.asset)
					.where(eq(dbSchema.asset.id, input.id))
					.for("update");
				const organizationId = yield* homeOrganizationId(resource);
				if (!owner || !organizationId)
					return yield* new AppErrors.NotFoundError({
						reason: "ASSET_NOT_FOUND",
						message: "Asset not found",
					});
				yield* requireEligibleOwner({
					organizationId,
					userId: owner.userId,
				});
				const [asset] = yield* db
					.update(dbSchema.asset)
					.set({
						keptIn: "library",
						updatedAt: new Date(),
					})
					.where(eq(dbSchema.asset.id, input.id))
					.returning({
						...getColumns(dbSchema.asset),
					});
				return asset;
			}),
		).pipe(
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

		const admitted = yield* admit({
			stage: "metadata",
			assetIds: [
				input.id,
			],
			mode: "apply",
			onlyMissing: true,
		}).pipe(Effect.orDie);

		return {
			data:
				admitted.length > 0
					? {
							...asset,
							metadataStatus: "pending" as const,
						}
					: asset,
		};
	});

const createAssetsFromUploadsProcedure = authed.asset.createFromUploads
	.use(requireOrganization("create_asset"))
	.effect(function* ({ input, context, errors }) {
		const route = UPLOAD_ROUTES[input.route];

		if (input.files.length > route.maxFiles) {
			return yield* declaredErrors(errors).BadRequestError(
				new AppErrors.BadRequestError({
					reason: "UPLOAD_TOO_MANY_FILES",
					params: {
						maxFiles: route.maxFiles,
					},
					message: `Too many files. Max allowed: ${route.maxFiles}.`,
				}),
			);
		}

		const { results, runId } = yield* createAssetsFromUploads({
			route: input.route,
			files: input.files,
			uploadKey: input.uploadKey,
			userId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
		}).pipe(Effect.orDie);
		return {
			data: results,
			runId,
		};
	});

const deleteAssets = authed.asset.delete.effect(function* ({
	input,
	context,
	errors,
}) {
	yield* deleteResourcesWithAuthorization({
		resourceType: "asset",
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
		message: "Assets deleted successfully",
	};
});

const prepareAssetAgainProcedure = authed.asset.prepareAgain
	.use(
		requireEntityAccess("asset", "edit", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		yield* writePermitted(
			{
				resourceType: "asset",
				resourceIds: [
					input.id,
				],
				permission: "edit",
				actor: {
					userId: context.auth.user.id,
					zedToken: readRevision(context, input),
				},
			},
			prepareAssetAgain({
				userId: context.auth.user.id,
				assetId: input.id,
			}),
		).pipe(
			Effect.catchTag("PrepareAgainRefused", (refused) =>
				Effect.fail(prepareAgainError(refused)),
			),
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
			message: "Asset queued for processing",
		};
	});

const generateAssetMetadata = authed.asset.generateMetadata
	.use(
		requireEntityAccess("asset", "edit", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const { result: admitted } = yield* writePermitted(
			{
				resourceType: "asset",
				resourceIds: [
					input.id,
				],
				permission: "edit",
				actor: {
					userId: context.auth.user.id,
					zedToken: readRevision(context, input),
				},
			},
			inActivityRun(
				{
					userId: context.auth.user.id,
					kind: "suggest_metadata",
					organizationId: homeOrganization("asset", input.id),
				},
				(runId) =>
					admit({
						stage: "metadata",
						assetIds: [
							input.id,
						],
						mode: "review",
						userId: context.auth.user.id,
						run: {
							id: runId,
						},
					}),
			),
		).pipe(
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
		if (admitted.length === 0) {
			return yield* declaredErrors(errors).BadRequestError(
				new AppErrors.BadRequestError({
					reason: "METADATA_GENERATION_UNAVAILABLE",
					message:
						"The asset is not a prepared library asset of an organisation with a utility model",
				}),
			);
		}

		return {
			success: true,
			message: "Metadata generation queued",
		};
	});

const dismissMetadataSuggestion = authed.asset.dismissMetadataSuggestion
	.use(
		requireEntityAccess("asset", "edit", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		yield* writePermitted(
			{
				resourceType: "asset",
				resourceIds: [
					input.id,
				],
				permission: "edit",
				actor: {
					userId: context.auth.user.id,
					zedToken: readRevision(context, input),
				},
			},
			db
				.update(dbSchema.asset)
				.set({
					metadataSuggestion: null,
				})
				.where(
					and(
						eq(dbSchema.asset.id, input.id),
						eq(dbSchema.asset.metadataGeneration, input.generation),
					),
				),
		).pipe(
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
		};
	});

const missingMetadata = authed.asset.missingMetadata
	.use(requireOrganization())
	.effect(function* ({ context, errors }) {
		const assetIds = yield* assetsMissingMetadata({
			userId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
			zedToken: readRevision(context),
		}).pipe(permissionRead(errors));
		return {
			count: assetIds.length,
		};
	});

const generateMissingMetadata = authed.asset.generateMissingMetadata
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const organizationId = context.auth.session.activeOrganizationId;
		const actor = {
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		};
		const missing = yield* assetsMissingMetadata({
			...actor,
			organizationId,
			ids: input.ids,
		}).pipe(permissionRead(errors));
		// The assets' home is the organisation; under its lock a revocation committed first drops them.
		const { result: admitted } = yield* writeRelationships(
			{
				organizationIds: [
					organizationId,
				],
			},
			Effect.gen(function* () {
				const editable = yield* permittedIds("asset", missing, actor, "edit");
				return yield* inActivityRun(
					{
						userId: actor.userId,
						kind: "fill_metadata",
						organizationId,
					},
					(runId) =>
						admit({
							stage: "metadata",
							assetIds: missing.filter((id) => editable.has(id)),
							mode: "apply",
							onlyMissing: true,
							userId: actor.userId,
							run: {
								id: runId,
							},
						}),
				);
			}),
		).pipe(
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"UnavailableError",
				]),
				Effect.die,
			),
		);
		return {
			count: admitted.length,
		};
	});

export const assetRouter = {
	list: listAssets,
	save: saveAsset,
	createFromUploads: createAssetsFromUploadsProcedure,
	addToLibrary: addAssetToLibrary,
	find: findAsset,
	delete: deleteAssets,
	prepareAgain: prepareAssetAgainProcedure,
	generateMetadata: generateAssetMetadata,
	dismissMetadataSuggestion,
	missingMetadata,
	generateMissingMetadata,
};
