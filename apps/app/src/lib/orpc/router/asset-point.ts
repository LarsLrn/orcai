import { browseAssetPoints, buildQdrantFilter } from "@orcai/qdrant";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import {
	linkedPoints,
	onSearchGeneration,
	repositoryAssetScope,
	searchRepositories,
} from "@/lib/blocks/repository-search";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import {
	requireEntitiesAccess,
	requireEntityAccess,
} from "@/lib/orpc/middlewares/permission";

const searchRepositoryAssetPoint = authed.assetPoint.searchRepository
	.use(
		requireEntityAccess("block", "read", {
			entityId: "repositoryId",
		}),
	)
	.effect(function* ({ input, errors }) {
		const [answer] = yield* searchRepositories([
			input,
		]).pipe(
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"ConflictError",
					"NotFoundError",
				]),
				Effect.die,
			),
		);
		return answer;
	});

const searchRepositoriesAssetPoint = authed.assetPoint.searchRepositories
	.use(
		requireEntitiesAccess("block", "read", ({ searches }) =>
			searches.map(({ repositoryId }) => repositoryId),
		),
	)
	.effect(function* ({ input, errors }) {
		return {
			results: yield* searchRepositories(input.searches).pipe(
				Effect.catchTags(
					Struct.pick(declaredErrors(errors), [
						"ConflictError",
						"NotFoundError",
					]),
					Effect.die,
				),
			),
		};
	});

const BROWSE_PAGE_SIZE = 50;

const browseRepositoryAssetPoint = authed.assetPoint.browseRepository
	.use(
		requireEntityAccess("block", "read", {
			entityId: "repositoryId",
		}),
	)
	.effect(function* ({ input, errors }) {
		const declared = declaredErrors(errors);
		const assetIds = yield* repositoryAssetScope(
			input.repositoryId,
			input.assetId
				? [
						input.assetId,
					]
				: undefined,
		).pipe(
			Effect.catchTags(
				Struct.pick(declared, [
					"NotFoundError",
				]),
				Effect.die,
			),
		);

		if (assetIds.length === 0) {
			return {
				data: [],
				nextCursor: null,
			};
		}

		return yield* onSearchGeneration(
			browseAssetPoints({
				filter: buildQdrantFilter({
					blockId: input.repositoryId,
					assetIds,
				}),
				order: input.assetId ? "reading" : "point",
				cursor: input.cursor,
				limit: BROWSE_PAGE_SIZE,
			}),
		).pipe(
			Effect.flatMap((page) =>
				linkedPoints(page.data).pipe(
					Effect.map((data) => ({
						...page,
						data,
					})),
				),
			),
			Effect.catchTags(
				Struct.pick(declared, [
					"ConflictError",
				]),
				Effect.die,
			),
		);
	});

export const assetPointRouter = {
	searchRepository: searchRepositoryAssetPoint,
	searchRepositories: searchRepositoriesAssetPoint,
	browseRepository: browseRepositoryAssetPoint,
};
