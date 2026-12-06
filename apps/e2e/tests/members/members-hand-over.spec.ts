import type { Locator, Page } from "@playwright/test";
import { type ApiClient, createApiClient } from "../../fixtures/api";
import { baseURL } from "../../fixtures/env";
import { expect, test } from "../../fixtures/index";
import {
	adoptZedToken,
	behaviourInput,
	memberRow,
	reachPage,
} from "../../fixtures/members/members";
import { message } from "../../fixtures/messages";
import { enterApp, open } from "../../fixtures/navigation";
import type { WorkerOrganisation } from "../../fixtures/organisation";
import { addMember, createUser } from "../../fixtures/users";

/** The receiver row whose name or email is exactly `text`. */
const receiverRow = (dialog: Locator, text: string) =>
	dialog.getByRole("button").filter({
		has: dialog.page().getByText(text, {
			exact: true,
		}),
	});

const searchReceivers = (dialog: Locator, search: string) =>
	dialog
		.getByRole("textbox", {
			name: message("ownership_receiver_search_placeholder"),
		})
		.fill(search);

/**
 * Search for one member and choose them once `leftOut`, a member listed
 * before the search, is gone: rows above the match move when it filters.
 */
const chooseReceiver = async (
	dialog: Locator,
	search: string,
	leftOut: string,
) => {
	await expect(receiverRow(dialog, leftOut)).toBeVisible();
	await searchReceivers(dialog, search);
	await expect(receiverRow(dialog, leftOut)).toHaveCount(0);
	await receiverRow(dialog, search).click();
	await expect(
		dialog.getByRole("button", {
			name: message("ownership_receiver_change_button"),
		}),
	).toBeVisible();
};

/** A new bot that `member` owns. */
const createBot = async (member: ApiClient) => {
	const { data: behaviour } = await member.block.create(
		behaviourInput(`E2E Handed Behaviour ${Date.now()}`),
	);
	const { data: bot } = await member.bot.save({
		name: `E2E Handed Bot ${Date.now()}`,
		description: "Created by the members slice.",
		status: "ready",
		behaviourId: behaviour.id,
		repositoryIds: [],
	});
	return bot;
};

const openHandOver = async (
	page: Page,
	organisation: WorkerOrganisation,
	bot: {
		id: string;
		name: string;
	},
) => {
	await enterApp(page, organisation.slug);
	await open(page, `/app/library/bots/${bot.id}`);
	await page
		.getByRole("button", {
			name: message("common_more_actions"),
		})
		.click();
	await page
		.getByRole("menuitem", {
			name: message("ownership_hand_over_action"),
		})
		.click();
	return page.getByRole("dialog", {
		name: message("ownership_hand_over_title", {
			name: bot.name,
		}),
	});
};

test("members: removing a member hands their block to the member chosen", async ({
	api,
	org,
	pageAs,
	zedTokens,
}) => {
	const user = await createUser("handing");
	await addMember(api.as("admin", org), {
		user,
		role: "member",
		zedTokens,
	});
	const client = createApiClient(
		baseURL(),
		user.session.cookieHeader,
		zedTokens,
	);
	await client.user.setActiveOrganization({
		organizationId: org.id,
	});
	const name = `E2E Handed Block ${user.id}`;
	const { data: block } = await client.block.create(behaviourInput(name));

	const page = await pageAs("admin");
	await enterApp(page, org.slug);
	await reachPage(page, "/app/members", message("members_page_title"));
	await memberRow(page, user.email)
		.getByRole("button", {
			name: message("common_more_actions"),
		})
		.click();
	await page
		.getByRole("menuitem", {
			name: message("members_remove_from_organisation_action"),
		})
		.click();

	// The acting admin receives by default, and any eligible member can instead.
	const dialog = page.getByRole("alertdialog");
	await expect(
		dialog.getByText(
			message("ownership_receiver_description", {
				content: "1 block",
			}),
		),
	).toBeVisible();
	await expect(dialog.getByText(org.users.admin.email)).toBeVisible();
	await dialog
		.getByRole("button", {
			name: message("ownership_receiver_change_button"),
		})
		.click();
	await chooseReceiver(dialog, org.users.manager.email, org.users.admin.email);
	await expect(dialog.getByText(org.users.manager.email)).toBeVisible();
	await dialog
		.getByRole("button", {
			name: message("common_remove_button"),
			exact: true,
		})
		.click();
	await expect(dialog).toHaveCount(0);
	await expect(memberRow(page, user.email)).toHaveCount(0);

	await adoptZedToken(page, zedTokens);
	const found = await api.as("manager").block.find({
		id: block.id,
	});
	expect(found.data.userId).toBe(org.users.manager.id);

	const receiverPage = await pageAs("manager");
	await enterApp(receiverPage, org.slug);
	await open(receiverPage, "/app/library/behaviours");
	await expect(
		receiverPage.getByRole("link", {
			name,
			exact: true,
		}),
	).toBeVisible();
});

test("members: deleting an account in the instance hands its content to the organisation's admin", async ({
	api,
	org,
	pageAsWellKnownAdmin,
	zedTokens,
}) => {
	const user = await createUser("leaving");
	await addMember(api.as("admin", org), {
		user,
		role: "member",
		zedTokens,
	});
	const client = createApiClient(
		baseURL(),
		user.session.cookieHeader,
		zedTokens,
	);
	await client.user.setActiveOrganization({
		organizationId: org.id,
	});
	const { data: block } = await client.block.create(
		behaviourInput(`E2E Deleted Owner ${user.id}`),
	);
	const [owned] = (
		await api.asWellKnownAdmin().instance.ownedContent({
			userIds: [
				user.id,
			],
		})
	).data;
	const receiver = owned?.defaultReceiver;
	if (!receiver?.email)
		throw new Error("The organisation has no admin to receive.");

	const page = await pageAsWellKnownAdmin();
	await open(page, "/instance/users");
	await memberRow(page, user.email)
		.getByRole("button", {
			name: message("common_more_actions"),
		})
		.click();
	await page
		.getByRole("menuitem", {
			name: message("instance_users_table_delete_menu_item"),
		})
		.click();

	// One row per organisation where the account owns something.
	const dialog = page.getByRole("alertdialog");
	await expect(
		dialog.getByText(org.name, {
			exact: true,
		}),
	).toBeVisible();
	await expect(dialog.getByText(receiver.email)).toBeVisible();
	await dialog
		.getByRole("button", {
			name: message("common_delete_button"),
			exact: true,
		})
		.click();
	await expect(dialog).toHaveCount(0);
	await expect(memberRow(page, user.email)).toHaveCount(0);

	await adoptZedToken(page, zedTokens);
	const found = await api.asWellKnownAdmin().block.find({
		id: block.id,
	});
	expect(found.data.userId).toBe(receiver.id);
});

test("members: the owner hands a bot over and keeps Can manage", async ({
	api,
	org,
	pageAs,
	zedTokens,
}) => {
	// A member who does not manage groups finds the receiver by name.
	const receiver = await createUser("receiving");
	await addMember(api.as("admin", org), {
		user: receiver,
		role: "member",
		zedTokens,
	});
	const receiverClient = createApiClient(
		baseURL(),
		receiver.session.cookieHeader,
		zedTokens,
	);
	await receiverClient.user.setActiveOrganization({
		organizationId: org.id,
	});
	const { data: admin } = await api.as("admin").user.me({});

	const bot = await createBot(api.as("member"));

	const page = await pageAs("member");
	const dialog = await openHandOver(page, org, bot);
	await chooseReceiver(dialog, receiver.name, admin.name);
	await dialog
		.getByRole("button", {
			name: message("ownership_hand_over_action"),
			exact: true,
		})
		.click();
	await expect(dialog).toHaveCount(0);

	await adoptZedToken(page, zedTokens);
	const asReceiver = await receiverClient.bot.find({
		id: bot.id,
	});
	expect(asReceiver.data.userId).toBe(receiver.id);
	// The previous owner keeps Can manage, so it still manages access.
	const asPrevious = await api.as("member").bot.find({
		id: bot.id,
	});
	expect(asPrevious.data.capabilities.manage_access).toBe(true);
});

test("members: a receiver pressed while the search loads is chosen on release", async ({
	api,
	orgs,
	pageAs,
}) => {
	// Its only receivers are the admin and, below, the manager.
	const organisation = await orgs.create(`E2E Pressed Receiver ${Date.now()}`);
	const { data: admin } = await api.as("admin", organisation).user.me({});
	const { data: manager } = await api.as("manager", organisation).user.me({});

	const bot = await createBot(api.as("member", organisation));

	const page = await pageAs("member", organisation);
	const dialog = await openHandOver(page, organisation, bot);
	const adminRow = receiverRow(dialog, admin.name);
	const managerRow = receiverRow(dialog, manager.name);
	await expect(managerRow).toBeVisible();

	// The search's answer waits until the test lets it through.
	let markSearched: () => void = () => undefined;
	const searched = new Promise<void>((resolve) => {
		markSearched = resolve;
	});
	let answer: () => void = () => undefined;
	const answered = new Promise<void>((resolve) => {
		answer = resolve;
	});
	await page.route(/\/receivers$/, async (route) => {
		if (route.request().postData()?.includes(admin.name)) {
			markSearched();
			await answered;
		}
		await route.continue();
	});
	await adminRow.hover();
	const pressed = await adminRow.elementHandle();
	await page.mouse.down();
	await searchReceivers(dialog, admin.name);

	// While the search loads, the list it replaces stays with the pressed row.
	await searched;
	await expect(managerRow).toBeVisible();
	expect(await pressed?.evaluate((row) => row.isConnected)).toBe(true);

	answer();
	await expect(managerRow).toHaveCount(0);
	await expect(adminRow).toBeVisible();
	expect(await pressed?.evaluate((row) => row.isConnected)).toBe(true);
	await page.mouse.up();

	await expect(
		dialog.getByText(
			message("ownership_hand_over_confirm", {
				name: admin.name,
			}),
		),
	).toBeVisible();
});
