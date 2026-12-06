import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { attention, dismissFailure } from "@/lib/activity/attention";
import { dismissRun, listRunMembers, listRuns } from "@/lib/activity/runs";
import { activitySummary } from "@/lib/activity/summary";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import { readRevision } from "@/lib/authz/zed-token";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";

const summary = authed.activity.summary.effect(function* ({ context, errors }) {
	return yield* activitySummary({
		userId: context.auth.user.id,
		zedToken: readRevision(context),
	}).pipe(permissionRead(errors));
});

const runs = authed.activity.runs.effect(function* ({
	input,
	context,
	errors,
}) {
	return yield* listRuns(
		{
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		},
		input,
	).pipe(permissionRead(errors));
});

const attentionItems = authed.activity.attention.effect(function* ({
	context,
	errors,
}) {
	return yield* attention({
		userId: context.auth.user.id,
		zedToken: readRevision(context),
	}).pipe(permissionRead(errors));
});

const runMembers = authed.activity.runMembers.effect(function* ({
	input,
	context,
	errors,
}) {
	return yield* listRunMembers(
		{
			userId: context.auth.user.id,
			zedToken: readRevision(context),
		},
		input,
	).pipe(
		withPermissionsUnavailable,
		Effect.catchTags(
			Struct.pick(declaredErrors(errors), [
				"NotFoundError",
				"UnavailableError",
			]),
			Effect.die,
		),
	);
});

const dismissActivityRun = authed.activity.dismissRun.effect(function* ({
	input,
	context,
	errors,
}) {
	yield* dismissRun(input.runId, context.auth.user.id).pipe(
		Effect.catchTags(
			Struct.pick(declaredErrors(errors), [
				"BadRequestError",
				"NotFoundError",
			]),
			Effect.die,
		),
	);
	return {
		success: true,
	};
});

const dismissActivityFailure = authed.activity.dismissFailure.effect(
	function* ({ input, context, errors }) {
		yield* dismissFailure(
			{
				userId: context.auth.user.id,
				zedToken: readRevision(context),
			},
			input.occurrenceId,
		).pipe(
			withPermissionsUnavailable,
			Effect.catchTags(
				Struct.pick(declaredErrors(errors), [
					"NotFoundError",
					"UnavailableError",
				]),
				Effect.die,
			),
		);
		return {
			success: true,
		};
	},
);

export const activityRouter = {
	summary,
	runs,
	attention: attentionItems,
	runMembers,
	dismissRun: dismissActivityRun,
	dismissFailure: dismissActivityFailure,
};
