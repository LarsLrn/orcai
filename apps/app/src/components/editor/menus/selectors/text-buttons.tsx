import { Toolbar } from "@base-ui/react/toolbar";
import type { Editor } from "@tiptap/core";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { controls, type EditorControl, useControl } from "../../controls";
import { LinkSelector } from "./link-selector";

const marks = [
	controls.bold,
	controls.italic,
	controls.underline,
	controls.strike,
	controls.code,
];

const MarkButton = ({
	editor,
	control,
}: {
	editor: Editor;
	control: EditorControl;
}) => {
	const { isActive, canRun, run } = useControl(editor, control);

	return (
		<Toolbar.Button
			aria-label={control.label()}
			aria-pressed={isActive}
			disabled={!canRun}
			className={cn(
				buttonVariants({
					variant: "ghost",
					size: "icon",
				}),
				"shrink-0 rounded-none data-disabled:pointer-events-none data-disabled:opacity-50",
			)}
			onClick={run}
		>
			<control.icon
				className={cn("size-4", isActive && "text-primary")}
				strokeWidth={2.5}
			/>
		</Toolbar.Button>
	);
};

export const TextButtons = ({ editor }: { editor: Editor }) => (
	<>
		{marks.map((control) => (
			<MarkButton key={control.label()} editor={editor} control={control} />
		))}
		<LinkSelector editor={editor} />
	</>
);
