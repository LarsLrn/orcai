import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import { readRevision } from "@/lib/authz/zed-token";
import { libraryAccess } from "@/lib/library/library-access";
import {
	libraryCounts,
	libraryOverview,
	searchLibrary,
} from "@/lib/library/library-browse";
import { authed } from "@/lib/orpc/implementation/authed";
import { declaredErrors } from "@/lib/orpc/implementation/declared-errors";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";

const counts = authed.library.counts
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const access = yield* libraryAccess({
			userId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
			zedToken: readRevision(context, input),
		});
		return {
			data: yield* libraryCounts(access, input).pipe(permissionRead(errors)),
		};
	});

const overview = authed.library.overview
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		return {
			data: yield* libraryOverview(input, {
				userId: context.auth.user.id,
				organizationId: context.auth.session.activeOrganizationId,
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
			),
		};
	});

const search = authed.library.search
	.use(requireOrganization())
	.effect(function* ({ input, context, errors }) {
		const reader = {
			userId: context.auth.user.id,
			organizationId: context.auth.session.activeOrganizationId,
			zedToken: readRevision(context, input),
		};
		return yield* searchLibrary(
			input,
			reader,
			yield* libraryAccess(reader),
		).pipe(permissionRead(errors));
	});

export const libraryRouter = {
	counts,
	overview,
	search,
};
