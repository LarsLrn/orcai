import { normalizeEmail, type OrganizationId } from "@orcai/core";
import {
	buildOrderBy,
	DB,
	dbSchema,
	pageOf,
	type SortExpression,
	uniqueViolationConstraint,
} from "@orcai/db";
import type {
	ListOrganizationInvitationsInput,
	OrganizationInvitationSortKey,
} from "@orcai/schema";
import { checkEntityPermission } from "@orcai/spice-db";
import { and, desc, eq, getColumns, inArray, or, type SQL } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { invitationAddressedTo } from "@/lib/auth/invitation-signup";
import { withPermissionsUnavailable } from "@/lib/authz/permissions-unavailable";
import { readRevision } from "@/lib/authz/zed-token";
import * as AppErrors from "@/lib/effect/utils/errors";
import { inviteToOrganization } from "@/lib/organizations/organization-invitations";
import {
	acceptInvitation as acceptInvitedMembership,
	assertCanManageOrganizationAdmins,
	organizationRoleRequiresAdminControl,
} from "@/lib/organizations/organization-membership";
import { authed } from "@/lib/orpc/implementation/authed";
import {
	type DeclaredErrorConstructors,
	declaredErrors,
} from "@/lib/orpc/implementation/declared-errors";
import { os } from "@/lib/orpc/implementation/os";
import { permissionRead } from "@/lib/orpc/implementation/permission-read";
import { requireOrganization } from "@/lib/orpc/middlewares/organization";

const invitationOrderBy = (sort: ListOrganizationInvitationsInput["sort"]) =>
	buildOrderBy({
		sort,
		allowlist: {
			email: dbSchema.invitation.email,
			id: dbSchema.invitation.id,
			expiresAt: dbSchema.invitation.expiresAt,
			status: dbSchema.invitation.status,
			role: dbSchema.invitation.role,
			createdAt: dbSchema.invitation.createdAt,
		} satisfies Record<OrganizationInvitationSortKey, SortExpression>,
		defaultOrder: [
			desc(dbSchema.invitation.createdAt),
		],
		tieBreaker: {
			id: "id",
			expression: dbSchema.invitation.id,
		},
	});

/** Inviting, reopening or revoking an admin takes control over the organisation's admins. */
const requireAdminControl = (
	organizationId: OrganizationId,
	actor: Parameters<typeof assertCanManageOrganizationAdmins>[1],
	errors: DeclaredErrorConstructors,
) =>
	assertCanManageOrganizationAdmins(organizationId, actor).pipe(
		withPermissionsUnavailable,
		Effect.catchTags(
			Struct.pick(declaredErrors(errors), [
				"ForbiddenError",
				"UnavailableError",
			]),
			Effect.die,
		),
	);

/** One page of the invitations in `scope`, with the organisation's name and slug. */
const listInvitations = (
	scope: SQL | undefined,
	input: ListOrganizationInvitationsInput,
) =>
	Effect.gen(function* () {
		const db = yield* DB;

		const whereClause = and(
			scope,
			input.filters?.status
				? eq(dbSchema.invitation.status, input.filters.status)
				: undefined,
		);

		const orderBy = invitationOrderBy(input.sort);

		return yield* pageOf(
			db
				.select({
					...getColumns(dbSchema.invitation),
					organizationName: dbSchema.organization.name,
					organizationSlug: dbSchema.organization.slug,
					organizationLogo: dbSchema.organization.logo,
				})
				.from(dbSchema.invitation)
				.innerJoin(
					dbSchema.organization,
					eq(dbSchema.organization.id, dbSchema.invitation.organizationId),
				)
				.where(whereClause),
			input,
			orderBy,
		);
	});

const listOrganizationInvitations = authed.organizationInvitation.list
	.use(requireOrganization("invite_members"))
	.effect(function* ({ input, context }) {
		return yield* listInvitations(
			eq(
				dbSchema.invitation.organizationId,
				context.auth.session.activeOrganizationId,
			),
			input,
		).pipe(Effect.orDie);
	});

const listMyOrganizationInvitations =
	authed.organizationInvitation.listMine.effect(function* ({ input, context }) {
		return yield* listInvitations(
			invitationAddressedTo(context.auth.user.email),
			input,
		).pipe(Effect.orDie);
	});

/** Its recipient and inviter see an invitation, and so does whoever may invite to the active organisation. */
const findOrganizationInvitation = authed.organizationInvitation.find.effect(
	function* ({ input, context, errors }) {
		const declared = declaredErrors(errors);
		const db = yield* DB;
		const { activeOrganizationId } = context.auth.session;
		const findIn = (scope: SQL | undefined) =>
			db
				.select({
					...getColumns(dbSchema.invitation),
				})
				.from(dbSchema.invitation)
				.where(and(eq(dbSchema.invitation.id, input.id), scope))
				.limit(1);

		const [own] = yield* findIn(
			or(
				invitationAddressedTo(context.auth.user.email),
				eq(dbSchema.invitation.inviterId, context.auth.user.id),
			),
		).pipe(Effect.orDie);
		const inActiveOrganization = Effect.gen(function* () {
			if (!activeOrganizationId) return undefined;
			const invites = yield* checkEntityPermission({
				entityType: "organization",
				entityId: activeOrganizationId,
				permission: "invite_members",
				userId: context.auth.user.id,
				zedToken: readRevision(context),
			}).pipe(permissionRead(errors));
			if (!invites) return undefined;
			const [invitation] = yield* findIn(
				eq(dbSchema.invitation.organizationId, activeOrganizationId),
			).pipe(Effect.orDie);
			return invitation;
		});
		const invitation = own ?? (yield* inActiveOrganization);
		if (!invitation) {
			return yield* declared.NotFoundError(
				new AppErrors.NotFoundError({
					reason: "INVITATION_NOT_FOUND",
					message: "Invitation not found",
				}),
			);
		}

		return {
			data: invitation,
		};
	},
);

const validateOrganizationInvitation =
	os.organizationInvitation.validate.effect(function* ({ input }) {
		const db = yield* DB;

		const [row] = yield* db
			.select({
				...getColumns(dbSchema.invitation),
				organizationName: dbSchema.organization.name,
				organizationSlug: dbSchema.organization.slug,
			})
			.from(dbSchema.invitation)
			.innerJoin(
				dbSchema.organization,
				eq(dbSchema.organization.id, dbSchema.invitation.organizationId),
			)
			.where(eq(dbSchema.invitation.id, input.id))
			.limit(1)
			.pipe(Effect.orDie);

		const invalid = (
			reason: "not_found" | "consumed" | "expired",
		): {
			data: {
				isValid: false;
				reason: typeof reason;
				email: null;
				organizationName: null;
				organizationSlug: null;
			};
		} => ({
			data: {
				isValid: false,
				reason,
				email: null,
				organizationName: null,
				organizationSlug: null,
			},
		});

		if (!row) {
			return invalid("not_found");
		}

		if (row.status !== "pending") {
			return invalid("consumed");
		}

		if (row.expiresAt < new Date()) {
			return invalid("expired");
		}

		return {
			data: {
				isValid: true,
				reason: null,
				email: row.email,
				organizationName: row.organizationName,
				organizationSlug: row.organizationSlug,
			},
		};
	});

const createOrganizationInvitations = authed.organizationInvitation.create
	.use(requireOrganization("invite_members"))
	.effect(function* ({ input, context, errors }) {
		const declared = declaredErrors(errors);
		const organizationId = context.auth.session.activeOrganizationId;
		if (organizationRoleRequiresAdminControl(input.role)) {
			yield* requireAdminControl(
				organizationId,
				{
					userId: context.auth.user.id,
					zedToken: readRevision(context),
				},
				errors,
			);
		}

		const { invitations, skipped } = yield* inviteToOrganization({
			organizationId,
			emails: input.items.map((item) => item.email),
			role: input.role,
			expiresAt: input.expiresAt,
			locale: input.locale ?? context.auth.user.locale ?? "en",
			inviter: {
				id: context.auth.user.id,
				name: context.auth.user.name || context.auth.user.email,
			},
		}).pipe(
			Effect.catchTags(
				Struct.pick(declared, [
					"NotFoundError",
				]),
				Effect.die,
			),
		);
		return {
			data: invitations,
			skipped,
		};
	});

const updateOrganizationInvitation = authed.organizationInvitation.update
	.use(requireOrganization("invite_members"))
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const declared = declaredErrors(errors);
		const organizationId = context.auth.session.activeOrganizationId;
		const inOrganization = and(
			eq(dbSchema.invitation.id, input.id),
			eq(dbSchema.invitation.organizationId, organizationId),
		);
		const notFound = new AppErrors.NotFoundError({
			reason: "INVITATION_NOT_FOUND",
			id: input.id,
			message: "Organization invitation not found",
		});

		const [existing] = yield* db
			.select({
				role: dbSchema.invitation.role,
			})
			.from(dbSchema.invitation)
			.where(inOrganization)
			.limit(1)
			.pipe(Effect.orDie);
		if (!existing) return yield* declared.NotFoundError(notFound);

		if (organizationRoleRequiresAdminControl(existing.role)) {
			yield* requireAdminControl(
				organizationId,
				{
					userId: context.auth.user.id,
					zedToken: readRevision(context),
				},
				errors,
			);
		}

		const [invitation] = yield* db
			.update(dbSchema.invitation)
			.set({
				status: input.status,
				expiresAt: input.expiresAt,
				updatedAt: new Date(),
			})
			.where(inOrganization)
			.returning({
				...getColumns(dbSchema.invitation),
			})
			.pipe(
				Effect.catchIf(
					(error) =>
						uniqueViolationConstraint(error) ===
						"invitation_org_pending_email_unique",
					(cause) =>
						Effect.fail(
							new AppErrors.ConflictError({
								reason: "ALREADY_EXISTS",
								message: "This address already has a pending invitation.",
								cause,
							}),
						),
				),
				Effect.catchTags(
					Struct.pick(declared, [
						"ConflictError",
					]),
					Effect.die,
				),
			);
		if (!invitation) return yield* declared.NotFoundError(notFound);

		return {
			data: invitation,
		};
	});

const deleteOrganizationInvitations = authed.organizationInvitation.delete
	.use(requireOrganization("invite_members"))
	.effect(function* ({ input, context, errors }) {
		const db = yield* DB;
		const organizationId = context.auth.session.activeOrganizationId;

		const ids = input.refs.map((ref) => ref.id);
		const existingInvitations = yield* db
			.select({
				id: dbSchema.invitation.id,
				role: dbSchema.invitation.role,
			})
			.from(dbSchema.invitation)
			.where(
				and(
					eq(dbSchema.invitation.organizationId, organizationId),
					inArray(dbSchema.invitation.id, ids),
				),
			)
			.pipe(Effect.orDie);

		if (existingInvitations.length !== ids.length) {
			return yield* declaredErrors(errors).NotFoundError(
				new AppErrors.NotFoundError({
					reason: "INVITATION_NOT_FOUND",
					message: "One or more organization invitations were not found",
				}),
			);
		}

		if (
			existingInvitations.some((invitation) =>
				organizationRoleRequiresAdminControl(invitation.role),
			)
		) {
			yield* requireAdminControl(
				organizationId,
				{
					userId: context.auth.user.id,
					zedToken: readRevision(context),
				},
				errors,
			);
		}

		yield* db
			.delete(dbSchema.invitation)
			.where(
				and(
					eq(dbSchema.invitation.organizationId, organizationId),
					inArray(dbSchema.invitation.id, ids),
				),
			)
			.pipe(Effect.orDie);

		return {
			success: true,
			message: "Organization invitations deleted successfully",
		};
	});

const respondToOrganizationInvitation =
	authed.organizationInvitation.respond.effect(function* ({
		input,
		context,
		errors,
	}) {
		const db = yield* DB;
		const declared = declaredErrors(errors);

		const acceptInvitation = Effect.gen(function* () {
			const { organizationId } = yield* acceptInvitedMembership({
				invitationId: input.id,
				userId: context.auth.user.id,
				email: context.auth.user.email,
			}).pipe(
				Effect.catchTags(
					Struct.pick(declared, [
						"NotFoundError",
						"BadRequestError",
						"ForbiddenError",
					]),
					Effect.die,
				),
			);

			if (!context.auth.session.activeOrganizationId) {
				yield* db
					.update(dbSchema.session)
					.set({
						activeOrganizationId: organizationId,
					})
					.where(eq(dbSchema.session.id, context.auth.session.id))
					.pipe(Effect.orDie);
			}

			return {
				success: true,
				message: "Invitation accepted successfully",
			};
		});

		const rejectInvitation = Effect.gen(function* () {
			const invitation = yield* db.query.invitation
				.findFirst({
					where: {
						id: {
							eq: input.id,
						},
					},
				})
				.pipe(Effect.orDie);
			if (!invitation) {
				return yield* declared.NotFoundError(
					new AppErrors.NotFoundError({
						reason: "INVITATION_NOT_FOUND",
						message: "Organization invitation not found",
					}),
				);
			}

			if (
				normalizeEmail(invitation.email) !==
				normalizeEmail(context.auth.user.email)
			) {
				return yield* declared.ForbiddenError(
					new AppErrors.ForbiddenError({
						reason: "INVITATION_RESPONSE_FORBIDDEN",
						message: "You are not allowed to respond to this invitation",
						data: {
							permission: "respond",
							entityType: "organizationInvitation",
						},
					}),
				);
			}

			if (invitation.expiresAt < new Date()) {
				return yield* declared.BadRequestError(
					new AppErrors.BadRequestError({
						reason: "INVITATION_EXPIRED",
						message: "Invitation has expired",
					}),
				);
			}

			if (invitation.status === "accepted") {
				return yield* declared.BadRequestError(
					new AppErrors.BadRequestError({
						reason: "INVITATION_ALREADY_ACCEPTED",
						message: "Accepted invitations cannot be rejected",
					}),
				);
			}

			const rejected = yield* db
				.update(dbSchema.invitation)
				.set({
					status: "rejected",
					updatedAt: new Date(),
				})
				.where(
					and(
						eq(dbSchema.invitation.id, input.id),
						eq(dbSchema.invitation.status, invitation.status),
					),
				)
				.returning({
					id: dbSchema.invitation.id,
				})
				.pipe(Effect.orDie);
			if (rejected.length === 0)
				return yield* declared.BadRequestError(
					new AppErrors.BadRequestError({
						reason: "INVITATION_CHANGED",
						message: "Invitation changed while responding",
					}),
				);

			return {
				success: true,
				message: "Invitation rejected successfully",
			};
		});

		switch (input.response) {
			case "accept":
				return yield* acceptInvitation;
			case "reject":
				return yield* rejectInvitation;
			default:
				return yield* declared.BadRequestError(
					new AppErrors.BadRequestError({
						reason: "INVITATION_RESPONSE_INVALID",
						message: "Invalid response to organization invitation",
					}),
				);
		}
	});

export const organizationInvitationRouter = {
	list: listOrganizationInvitations,
	listMine: listMyOrganizationInvitations,
	create: createOrganizationInvitations,
	find: findOrganizationInvitation,
	validate: validateOrganizationInvitation,
	update: updateOrganizationInvitation,
	delete: deleteOrganizationInvitations,
	respond: respondToOrganizationInvitation,
};
