import {
	type EmbeddingTestFailure,
	listProviderModels,
	testEmbedding,
} from "@orcai/ai";
import { sendJobBatch } from "@orcai/pg-boss";
import {
	embeddingProgress as countEmbeddings,
	embeddingsRebuilding,
	retryFailedEmbeddings as retryFailed,
	startPreparingAssetsAgain,
} from "@orcai/preparation";
import {
	configureEmbeddings,
	embeddingSettings,
	reembedEmbeddings as reembed,
	storedEmbeddingApiKey,
} from "@orcai/qdrant";
import { type ErrorReason, RECONCILE_EMBEDDINGS_JOB_NAME } from "@orcai/schema";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import * as AppErrors from "@/lib/effect/utils/errors";
import { authed } from "@/lib/orpc/implementation/authed";
import {
	type DeclaredErrorConstructors,
	declaredErrors,
} from "@/lib/orpc/implementation/declared-errors";
import { requireInstanceAdminMiddleware } from "@/lib/orpc/middlewares/auth";
import { listingFailed } from "@/lib/orpc/router/helpers/model-listing";

const TEST_FAILURE_REASONS = {
	"key-rejected": "EMBEDDING_KEY_REJECTED",
	unreachable: "EMBEDDING_ENDPOINT_UNREACHABLE",
	"model-not-found": "EMBEDDING_MODEL_NOT_FOUND",
	"invalid-response": "EMBEDDING_RESPONSE_INVALID",
} as const satisfies Record<EmbeddingTestFailure, ErrorReason>;

/** The key a request brings, else the stored one. */
const apiKeyOf = (
	apiKey: string | undefined,
	errors: DeclaredErrorConstructors,
) =>
	Effect.gen(function* () {
		const key = apiKey ?? (yield* storedEmbeddingApiKey.pipe(Effect.orDie));
		if (key === undefined) {
			return yield* declaredErrors(errors).BadRequestError(
				new AppErrors.BadRequestError({
					reason: "EMBEDDING_API_KEY_REQUIRED",
					message: "The first embedding setup needs an API key",
				}),
			);
		}
		return key;
	});

/** Wakes the reconciler, which moves every file onto a new generation; its schedule catches up when the wake-up cannot be queued. */
const wakeReconciler = sendJobBatch({
	jobName: RECONCILE_EMBEDDINGS_JOB_NAME,
	jobs: [
		{
			data: {},
		},
	],
}).pipe(
	Effect.catch((error) =>
		Effect.logWarning(
			{
				error,
			},
			"Could not wake the embedding reconciler",
		),
	),
);

const currentEmbeddings = embeddingSettings.pipe(
	Effect.orDie,
	Effect.map((settings) =>
		settings
			? {
					generation: settings.generation,
					baseUrl: settings.baseUrl,
					model: settings.model,
					dimensions: settings.dimensions,
					queryPrefix: settings.queryPrefix,
					passagePrefix: settings.passagePrefix,
					apiKeySet: true,
				}
			: null,
	),
);

const find = authed.instanceSettings.find
	.use(requireInstanceAdminMiddleware)
	.effect(function* () {
		return {
			data: {
				embeddings: yield* currentEmbeddings,
			},
		};
	});

const embeddingsStatus = authed.instanceSettings.embeddingsStatus.effect(
	function* () {
		return {
			data: {
				configured: (yield* embeddingSettings.pipe(Effect.orDie)) !== undefined,
				rebuilding: yield* embeddingsRebuilding.pipe(Effect.orDie),
			},
		};
	},
);

const discoverEmbeddingModels = authed.instanceSettings.discoverEmbeddingModels
	.use(requireInstanceAdminMiddleware)
	.effect(function* ({ input, errors }) {
		const apiKey = yield* apiKeyOf(input.apiKey, errors);
		const listed = yield* listProviderModels("openai-compatible", {
			apiKey,
			endpoint: input.baseUrl,
		}).pipe(
			Effect.catchIf(
				(error) => error.failure === "unsupported",
				() => Effect.succeed(undefined),
			),
			Effect.mapError(
				listingFailed("Failed to list the embedding endpoint's models"),
			),
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"BadRequestError",
				]),
			),
		);

		return {
			data: {
				// Endpoints that report capabilities name their embedding models; the others list everything.
				models: (listed ?? [])
					.filter(
						(model) =>
							model.capabilities === null ||
							model.capabilities.includes("embedding"),
					)
					.map((model) => model.providerModelId)
					.sort(),
				listed: listed !== undefined,
			},
		};
	});

const updateEmbeddings = authed.instanceSettings.updateEmbeddings
	.use(requireInstanceAdminMiddleware)
	.effect(function* ({ input, errors }) {
		const declared = declaredErrors(errors);
		// The key the test embedding used is the one stored, even if another save changed it meanwhile.
		const apiKey = yield* apiKeyOf(input.apiKey, errors);
		const dimensions = yield* testEmbedding({
			baseUrl: input.baseUrl,
			apiKey,
			model: input.model,
		}).pipe(
			Effect.catchTag("EmbeddingTestError", (cause) =>
				declared.BadRequestError(
					new AppErrors.BadRequestError({
						reason: TEST_FAILURE_REASONS[cause.failure],
						message: "The test embedding failed",
						cause,
					}),
				),
			),
		);
		const { generation } = yield* Effect.catchTags(
			configureEmbeddings(
				{
					baseUrl: input.baseUrl,
					apiKey,
					model: input.model,
					dimensions,
					queryPrefix: input.queryPrefix,
					passagePrefix: input.passagePrefix,
				},
				{
					reembedGeneration: input.reembedGeneration,
				},
			),
			{
				EmbeddingModelChangeError: (cause) =>
					declared.ConflictError(
						new AppErrors.ConflictError({
							reason: "EMBEDDING_MODEL_CHANGE_UNCONFIRMED",
							message:
								"Another embedding model or passage prefix re-embeds every file and needs confirming",
							cause,
						}),
					),
				EmbeddingGenerationChangedError: (cause) =>
					declared.ConflictError(
						new AppErrors.ConflictError({
							reason: "EMBEDDING_SETTING_CHANGED",
							message:
								"Another save changed the embedding setting since the model change was confirmed",
							cause,
						}),
					),
			},
			Effect.die,
		);
		yield* wakeReconciler;

		return {
			data: {
				generation,
				baseUrl: input.baseUrl,
				model: input.model,
				dimensions,
				queryPrefix: input.queryPrefix,
				passagePrefix: input.passagePrefix,
				apiKeySet: true,
			},
		};
	});

const embeddingProgress = authed.instanceSettings.embeddingProgress
	.use(requireInstanceAdminMiddleware)
	.effect(function* () {
		return {
			data: (yield* countEmbeddings.pipe(Effect.orDie)) ?? null,
		};
	});

const reembedEmbeddings = authed.instanceSettings.reembedEmbeddings
	.use(requireInstanceAdminMiddleware)
	.effect(function* ({ input, errors }) {
		const { started } = yield* Effect.catchTag(
			reembed(input.generation),
			"EmbeddingsNotConfiguredError",
			(cause) =>
				declaredErrors(errors).BadRequestError(
					new AppErrors.BadRequestError({
						reason: "EMBEDDINGS_NOT_CONFIGURED",
						message: "Embeddings are not set up",
						cause,
					}),
				),
			Effect.die,
		);
		if (started) yield* wakeReconciler;
		return {
			data: {
				started,
			},
		};
	});

const retryFailedEmbeddings = authed.instanceSettings.retryFailedEmbeddings
	.use(requireInstanceAdminMiddleware)
	.effect(function* ({ context }) {
		return {
			data: {
				admitted: yield* retryFailed(context.auth.user.id).pipe(Effect.orDie),
			},
		};
	});

const prepareAssetsAgain = authed.instanceSettings.prepareAssetsAgain
	.use(requireInstanceAdminMiddleware)
	.effect(function* ({ context, input }) {
		return {
			data: yield* startPreparingAssetsAgain(
				context.auth.user.id,
				input.scope,
			).pipe(Effect.orDie),
		};
	});

export const instanceSettingsRouter = {
	find,
	embeddingsStatus,
	discoverEmbeddingModels,
	updateEmbeddings,
	embeddingProgress,
	reembedEmbeddings,
	retryFailedEmbeddings,
	prepareAssetsAgain,
};
