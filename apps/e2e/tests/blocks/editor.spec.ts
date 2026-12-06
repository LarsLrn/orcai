import type { Locator, Page } from "@playwright/test";
import {
	type Api,
	expect,
	test,
	type WorkerOrganisation,
} from "../../fixtures/index";
import { message } from "../../fixtures/messages";
import { enterApp, open } from "../../fixtures/navigation";
import { runId } from "../../fixtures/organisation";

/** A member's own behaviour, open in its edit form. */
const openBehaviourEditor = async ({
	api,
	org,
	pageAs,
	viewport,
}: {
	api: Api;
	org: WorkerOrganisation;
	pageAs: (role: "member") => Promise<Page>;
	viewport?: {
		width: number;
		height: number;
	};
}) => {
	const block = await api.as("member").block.create({
		type: "behaviour",
		name: `E2E Editor ${runId()}`,
		status: "ready",
		config: {
			systemPrompt: "Created by the editor spec.",
		},
	});
	const detailPath = `/app/library/behaviours/${block.data.id}`;

	const page = await pageAs("member");
	await enterApp(page, org.slug);
	if (viewport) {
		await page.setViewportSize(viewport);
	}
	await open(page, `${detailPath}/edit`);

	return {
		page,
		detailPath,
		editor: page.getByLabel(message("blocks_behaviour_form_content_label")),
	};
};

const toolbarButton = (page: Page, key: string) =>
	page.getByRole("button", {
		name: message(key),
		exact: true,
	});

test("blocks: undo and redo follow edits in a behaviour's description", async ({
	api,
	org,
	pageAs,
}) => {
	const { page, editor } = await openBehaviourEditor({
		api,
		org,
		pageAs,
	});
	const undo = toolbarButton(page, "editor_control_undo");
	const redo = toolbarButton(page, "editor_control_redo");
	await expect(undo).toBeDisabled();
	await expect(redo).toBeDisabled();

	await editor.click();
	await page.keyboard.press("End");
	await page.keyboard.type(" Typed.");
	await expect(undo).toBeEnabled();

	await undo.click();
	await expect(editor).not.toContainText("Typed.");
	await expect(redo).toBeEnabled();
	await expect(undo).toBeDisabled();

	await redo.click();
	await expect(editor).toContainText("Typed.");
	await expect(redo).toBeDisabled();
});

test("blocks: the toolbar shows the heading at the cursor", async ({
	api,
	org,
	pageAs,
}) => {
	const { page, editor } = await openBehaviourEditor({
		api,
		org,
		pageAs,
	});
	await editor.click();

	await toolbarButton(page, "editor_control_paragraph").click();
	await page
		.getByRole("menuitem", {
			name: "H2",
		})
		.click();
	await expect(editor.getByRole("heading")).toHaveCount(1);
	await expect(
		page.getByRole("button", {
			name: "H2",
		}),
	).toBeVisible();
});

test("blocks: a behaviour's description takes a table and a YouTube video", async ({
	api,
	org,
	pageAs,
}) => {
	const { page, detailPath, editor } = await openBehaviourEditor({
		api,
		org,
		pageAs,
	});
	await editor.click();

	await toolbarButton(page, "editor_toolbar_youtube_tooltip").click();
	const link = page.getByLabel(
		message("editor_toolbar_youtube_popover_label"),
		{
			exact: true,
		},
	);
	const insert = page.getByRole("button", {
		name: message("editor_toolbar_youtube_insert_button"),
	});
	await link.fill("https://youtube.com/not-a-video");
	await expect(
		page.getByText(message("editor_toolbar_youtube_invalid_error")),
	).toBeVisible();
	await expect(insert).toBeDisabled();
	await link.fill("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
	await insert.click();
	await expect(editor.locator("iframe")).toHaveCount(1);

	await toolbarButton(page, "editor_control_table").click();
	await expect(editor.getByRole("table")).toBeVisible();
	await page.keyboard.type("First cell");

	await page
		.getByRole("button", {
			name: message("blocks_behaviour_form_update_submit_button"),
		})
		.click();
	await expect(page).toHaveURL(new RegExp(`${detailPath}$`));

	const table = page.getByRole("table");
	await expect(
		table.getByRole("columnheader", {
			name: "First cell",
		}),
	).toBeVisible();
	await expect(table.getByRole("row")).toHaveCount(3);
	await expect(page.locator("iframe")).toHaveAttribute(
		"src",
		"https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
	);
});

test("blocks: the editor toolbar scrolls to its inserts on a phone", async ({
	api,
	org,
	pageAs,
}) => {
	const { page, editor } = await openBehaviourEditor({
		api,
		org,
		pageAs,
		viewport: {
			width: 390,
			height: 844,
		},
	});

	await expect(toolbarButton(page, "editor_control_undo")).toBeVisible();
	const insertTable = toolbarButton(page, "editor_control_table");
	await expect(insertTable).not.toBeInViewport();
	await insertTable.scrollIntoViewIfNeeded();
	await expect(insertTable).toBeInViewport();
	await expect(
		toolbarButton(page, "editor_toolbar_youtube_tooltip"),
	).toBeInViewport();

	await editor.click();
	await insertTable.click();
	await expect(editor.getByRole("table")).toBeVisible();
});

const marks = [
	[
		"editor_control_bold",
		"strong",
	],
	[
		"editor_control_italic",
		"em",
	],
	[
		"editor_control_underline",
		"u",
	],
	[
		"editor_control_strike",
		"s",
	],
	[
		"editor_control_code",
		"code",
	],
] as const;

test("blocks: the bubble menu toggles marks on a selection and stays open", async ({
	api,
	org,
	pageAs,
}) => {
	const { page, editor } = await openBehaviourEditor({
		api,
		org,
		pageAs,
	});
	const menu = page.getByRole("toolbar", {
		name: message("editor_bubble_menu_label"),
	});
	await editor.click();
	await page.keyboard.type("Write to the lab");
	await page.keyboard.press("Shift+Home");
	await expect(menu).toBeVisible();

	for (const [key, tag] of marks) {
		const button = menu.getByRole("button", {
			name: message(key),
			exact: true,
		});
		for (const pressed of [
			true,
			false,
			true,
			false,
		]) {
			await button.click();
			await expect(button).toHaveAttribute("aria-pressed", String(pressed));
			await expect(editor.locator(tag)).toHaveText(
				pressed
					? [
							"Write to the lab",
						]
					: [],
			);
			await expect(menu).toBeVisible();
		}
	}

	const item = (key: string) =>
		menu.getByRole("button", {
			name: message(key),
			exact: true,
		});
	await item("editor_control_bold").focus();
	await page.keyboard.press("ArrowRight");
	await expect(item("editor_control_italic")).toBeFocused();
	await page.keyboard.press("ArrowLeft");
	await page.keyboard.press("ArrowLeft");
	await expect(
		menu.getByRole("button", {
			name: message("editor_control_paragraph"),
			exact: true,
		}),
	).toBeFocused();
	await expect(menu).toBeVisible();
});

/** The viewport box of the first occurrence of `text` in the editor. */
const textBox = (editor: Locator, text: string) =>
	editor.evaluate((root, text) => {
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const start = node.textContent?.indexOf(text) ?? -1;
			if (start >= 0) {
				const range = document.createRange();
				range.setStart(node, start);
				range.setEnd(node, start + text.length);
				const { left, right, top, height } = range.getBoundingClientRect();
				return {
					left,
					right,
					middle: top + height / 2,
				};
			}
		}
		throw new Error(`No "${text}" in the editor`);
	}, text);

test("blocks: the bubble menu follows a double-click and a drag", async ({
	api,
	org,
	pageAs,
}) => {
	const { page, editor } = await openBehaviourEditor({
		api,
		org,
		pageAs,
	});
	const menu = page.getByRole("toolbar", {
		name: message("editor_bubble_menu_label"),
	});
	const bold = menu.getByRole("button", {
		name: message("editor_control_bold"),
		exact: true,
	});
	const italic = menu.getByRole("button", {
		name: message("editor_control_italic"),
		exact: true,
	});
	await editor.click();
	await page.keyboard.type("Write to the lab");
	await expect(menu).toBeHidden();

	const lab = await textBox(editor, "lab");
	await page.mouse.dblclick((lab.left + lab.right) / 2, lab.middle);
	await expect(menu).toBeVisible();
	await bold.click();
	await expect(editor.locator("strong")).toHaveText([
		"lab",
	]);
	await expect(menu).toBeVisible();

	const to = await textBox(editor, "to");
	const the = await textBox(editor, "the");
	await page.mouse.move(to.left + 1, to.middle);
	await page.mouse.down();
	await page.mouse.move(the.right - 1, the.middle, {
		steps: 10,
	});
	await page.mouse.up();
	await expect(menu).toBeVisible();
	await italic.click();
	await expect(editor.locator("em")).toHaveText([
		"to the",
	]);
	await expect(editor.locator("strong")).toHaveText([
		"lab",
	]);

	await page.mouse.click(to.left + 1, to.middle);
	await expect(menu).toBeHidden();
});
