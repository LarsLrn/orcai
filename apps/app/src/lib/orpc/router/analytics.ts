import * as Effect from "effect/Effect";
import {
	instanceAnalytics,
	organizationAnalytics,
} from "@/lib/analytics/usage-analytics";
import { readRevision } from "@/lib/authz/zed-token";
import { authed } from "@/lib/orpc/implementation/authed";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { requireInstanceAdminMiddleware } from "@/lib/orpc/middlewares/auth";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";

const organization = authed.analytics.organization
	.use(requireOrganization("view_analytics"))
	.effect(function* ({ input, context, errors }) {
		return {
			data: yield* organizationAnalytics({
				organizationId: context.auth.session.activeOrganizationId,
				days: input.days,
				viewer: {
					userId: context.auth.user.id,
					zedToken: readRevision(context),
				},
			}).pipe(permissionRead(errors)),
		};
	});

const instance = authed.analytics.instance
	.use(requireInstanceAdminMiddleware)
	.effect(function* ({ input }) {
		return {
			data: yield* instanceAnalytics({
				days: input.days,
			}).pipe(Effect.orDie),
		};
	});

export const analyticsRouter = {
	organization,
	instance,
};
