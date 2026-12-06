import { Toolbar } from "@base-ui/react/toolbar";
import type { Editor } from "@tiptap/core";
import { LinkIcon } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";
import { LinkPopover, useLinkState } from "../../link-popover";

export const LinkSelector = ({ editor }: { editor: Editor }) => {
	const { canLink, isActive } = useLinkState(editor);

	return (
		<LinkPopover editor={editor}>
			<Toolbar.Button
				render={<PopoverTrigger />}
				disabled={!canLink}
				aria-label={m.editor_control_link()}
				className={cn(
					buttonVariants({
						variant: "ghost",
						size: "icon",
					}),
					"shrink-0 rounded-none data-disabled:pointer-events-none data-disabled:opacity-50",
				)}
			>
				<LinkIcon
					className={cn("size-4", isActive && "text-primary")}
					strokeWidth={2.5}
				/>
			</Toolbar.Button>
		</LinkPopover>
	);
};
