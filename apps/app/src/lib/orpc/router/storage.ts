import { buckets } from "@orcai/core";
import { DB } from "@orcai/db";
import {
	assetObjectKey,
	buildUploadPrefix,
	ensureQuotedEtag,
	processedAssetPrefix,
	shouldUseMultipartUpload,
	UPLOAD_ROUTES,
} from "@orcai/s3";
import {
	checkUpload,
	checkUploadFile,
	ensureBuckets,
	getDownloadUrl,
	getSignedPartUploadUrl,
	getSignedUploadUrl,
	normalizeUploadId,
	sendAbortMultipartUploadCommand,
	sendCompleteMultipartUploadCommand,
	sendCreateMultipartUploadCommand,
} from "@orcai/s3/server";
import * as Effect from "effect/Effect";
import { v4 as uuidv4 } from "uuid";
import { downloadName } from "@/lib/assets/download-name";
import * as AppErrors from "@/lib/effect/utils/errors";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { requireEntityAccess } from "@/lib/orpc/middlewares/permission";

const createUploadUrls = authed.storage.createUploadUrls.effect(function* ({
	input,
	context,
	errors,
}) {
	const uploadRoute = UPLOAD_ROUTES[input.route];

	if (input.files.length > uploadRoute.maxFiles) {
		return yield* declaredErrors(errors).BadRequestError(
			new AppErrors.BadRequestError({
				reason: "UPLOAD_TOO_MANY_FILES",
				params: {
					maxFiles: uploadRoute.maxFiles,
				},
				message: `Too many files. Max allowed: ${uploadRoute.maxFiles}.`,
			}),
		);
	}

	const files = yield* Effect.forEach(input.files, (file) =>
		checkUploadFile(input.route, file).pipe(
			Effect.map((fileType) => ({
				file,
				fileType,
			})),
			Effect.catch((rejected) =>
				declaredErrors(errors).BadRequestError(
					AppErrors.uploadRefused(rejected),
				),
			),
		),
	);

	const bucket = uploadRoute.bucket;
	const prefix = buildUploadPrefix({
		userId: context.auth.user.id,
		route: input.route,
	});

	yield* ensureBuckets.pipe(Effect.orDie);

	const presignedUrls = yield* Effect.forEach(
		files,
		({ file, fileType }) =>
			Effect.gen(function* () {
				const id = uuidv4();
				const filePath = assetObjectKey({
					prefix,
					id,
					fileType,
				});
				const objectMetadata = {
					...input.metadata,
					id,
					prefix,
					key: filePath,
					route: input.route,
					userId: context.auth.user.id,
					bucket,
				};

				const useMultipart = shouldUseMultipartUpload({
					route: input.route,
					fileSize: file.size,
				});

				if (!useMultipart) {
					return yield* getSignedUploadUrl({
						bucket,
						key: filePath,
						contentType: file.type,
						contentLength: file.size,
						expiresIn: uploadRoute.signedUrlExpiresIn,
					}).pipe(
						Effect.orDie,
						Effect.map((url) => ({
							mode: "single" as const,
							signedUrl: url,
							headers: {
								"Content-Type": file.type,
							},
							file: {
								objectKey: id,
								objectMetadata,
								name: file.name,
								size: file.size,
								type: file.type,
							},
						})),
					);
				}

				const multipartConfig = uploadRoute.multipart;
				const partSize = multipartConfig.partSize;
				const totalParts = Math.ceil(file.size / partSize);

				if (totalParts > 10_000) {
					return yield* declaredErrors(errors).BadRequestError(
						new AppErrors.BadRequestError({
							reason: "UPLOAD_FILE_TOO_LARGE",
							params: {
								fileName: file.name,
							},
							message: `File "${file.name}" has too many multipart chunks.`,
						}),
					);
				}

				const multipartUpload = yield* sendCreateMultipartUploadCommand({
					bucket,
					key: filePath,
					contentType: file.type,
					metadata: objectMetadata,
				}).pipe(Effect.orDie);

				const uploadId = multipartUpload.UploadId
					? normalizeUploadId(multipartUpload.UploadId)
					: undefined;

				if (!uploadId) {
					return yield* declaredErrors(errors).BadRequestError(
						new AppErrors.BadRequestError({
							reason: "UPLOAD_INIT_FAILED",
							message: "Failed to initialize multipart upload. Please retry.",
						}),
					);
				}

				const parts = yield* Effect.forEach(
					Array.from(
						{
							length: totalParts,
						},
						(_, index) => index + 1,
					),
					(partNumber) =>
						Effect.gen(function* () {
							const start = (partNumber - 1) * partSize;
							const size = Math.min(partSize, file.size - start);

							const signedUrl = yield* getSignedPartUploadUrl({
								bucket,
								key: filePath,
								uploadId,
								partNumber,
								contentLength: size,
								expiresIn: multipartConfig.partSignedUrlExpiresIn,
							}).pipe(Effect.orDie);

							return {
								signedUrl,
								partNumber,
								size,
							};
						}),
					{
						concurrency: 10,
					},
				);

				return {
					mode: "multipart" as const,
					parts,
					partSize,
					uploadId,
					file: {
						objectKey: id,
						objectMetadata,
						name: file.name,
						size: file.size,
						type: file.type,
					},
				};
			}),
		{
			concurrency: 10,
		},
	);

	return {
		data: presignedUrls,
		metadata: {
			route: input.route,
			prefix,
			bucket,
		},
	};
});

const createDownloadUrl = authed.storage.createDownloadUrl
	.use(
		requireEntityAccess("asset", "read", {
			entityId: "id",
		}),
	)
	.effect(function* ({ input, errors }) {
		const db = yield* DB;
		const expiry = 60 * 60;
		const asset = yield* db.query.asset
			.findFirst({
				where: {
					id: {
						eq: input.id,
					},
				},
				columns: {
					bucket: true,
					prefix: true,
					fileType: true,
					title: true,
					fileName: true,
				},
			})
			.pipe(Effect.orDie);
		if (!asset) {
			return yield* declaredErrors(errors).NotFoundError(
				new AppErrors.NotFoundError({
					reason: "ASSET_NOT_FOUND",
					message: "Asset not found",
				}),
			);
		}
		const filePath = (() => {
			if (!input.objectKey) {
				return assetObjectKey({
					prefix: asset.prefix,
					id: input.id,
					fileType: asset.fileType,
				});
			}

			if (!input.objectKey.startsWith(processedAssetPrefix(input.id))) {
				return undefined;
			}

			return input.objectKey;
		})();

		if (!filePath) {
			return yield* declaredErrors(errors).BadRequestError(
				new AppErrors.BadRequestError({
					reason: "UPLOAD_REQUEST_INVALID",
					message: "Object key must belong to the requested asset.",
				}),
			);
		}

		return yield* getDownloadUrl({
			bucket: input.objectKey ? buckets.processed.name : asset.bucket,
			key: filePath,
			expiresIn: expiry,
			filename:
				input.attachment && !input.objectKey ? downloadName(asset) : undefined,
		}).pipe(
			Effect.orDie,
			Effect.map((presignedUrl) => ({
				url: presignedUrl,
			})),
		);
	});

const completeMultipartUpload = authed.storage.completeMultipartUpload.effect(
	function* ({ input, context, errors }) {
		const uploadId = normalizeUploadId(input.uploadId);

		if (!uploadId) {
			return yield* declaredErrors(errors).BadRequestError(
				new AppErrors.BadRequestError({
					reason: "UPLOAD_REQUEST_INVALID",
					message: "Multipart upload ID is missing.",
				}),
			);
		}

		const validated = yield* checkUpload({
			file: input.file,
			route: input.route,
			userId: context.auth.user.id,
		}).pipe(
			Effect.catch((rejected) =>
				declaredErrors(errors).BadRequestError(
					AppErrors.uploadRefused(rejected),
				),
			),
		);

		const sortedParts = [
			...input.parts,
		]
			.sort((a, b) => a.partNumber - b.partNumber)
			.map((part) => ({
				ETag: ensureQuotedEtag(part.etag),
				PartNumber: part.partNumber,
			}));

		yield* sendCompleteMultipartUploadCommand({
			bucket: validated.bucket,
			key: validated.stagingKey,
			uploadId,
			parts: sortedParts,
		}).pipe(Effect.orDie);

		return {
			ok: true,
		};
	},
);

const abortMultipartUpload = authed.storage.abortMultipartUpload.effect(
	function* ({ input, context, errors }) {
		const uploadId = normalizeUploadId(input.uploadId);

		if (!uploadId) {
			return yield* declaredErrors(errors).BadRequestError(
				new AppErrors.BadRequestError({
					reason: "UPLOAD_REQUEST_INVALID",
					message: "Multipart upload ID is missing.",
				}),
			);
		}

		const validated = yield* checkUpload({
			file: input.file,
			route: input.route,
			userId: context.auth.user.id,
		}).pipe(
			Effect.catch((rejected) =>
				declaredErrors(errors).BadRequestError(
					AppErrors.uploadRefused(rejected),
				),
			),
		);

		yield* sendAbortMultipartUploadCommand({
			bucket: validated.bucket,
			key: validated.stagingKey,
			uploadId,
		}).pipe(Effect.orDie);

		return {
			ok: true,
		};
	},
);

export const storageRouter = {
	createUploadUrls,
	createDownloadUrl,
	completeMultipartUpload,
	abortMultipartUpload,
};
