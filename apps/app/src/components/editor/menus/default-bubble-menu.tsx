import { Toolbar } from "@base-ui/react/toolbar";
import { type Editor, isTextSelection } from "@tiptap/core";
import { BubbleMenu } from "@tiptap/react/menus";
import { useRef, useState } from "react";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import { m } from "@/paraglide/messages";
import { NodeSelector, TextAlignSelector, TextButtons } from "./selectors";

export const DefaultBubbleMenu = ({ editor }: { editor: Editor }) => {
	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const [isDragging, setIsDragging] = useState(false);
	const [startX, setStartX] = useState(0);
	const [startScrollLeft, setStartScrollLeft] = useState(0);

	const handleMouseDown = (e: React.MouseEvent) => {
		const container = scrollContainerRef.current;
		if (!container) return;

		setIsDragging(true);
		setStartX(e.pageX - container.offsetLeft);
		setStartScrollLeft(container.scrollLeft);
		container.style.cursor = "grabbing";
	};

	const handleMouseMove = (e: React.MouseEvent) => {
		if (!isDragging) return;

		e.preventDefault();
		const container = scrollContainerRef.current;
		if (!container) return;

		const x = e.pageX - container.offsetLeft;
		const walk = (x - startX) * 2;
		container.scrollLeft = startScrollLeft - walk;
	};

	const handleMouseUp = () => {
		setIsDragging(false);
		const container = scrollContainerRef.current;
		if (container) {
			container.style.cursor = "grab";
		}
	};

	const handleMouseLeave = () => {
		setIsDragging(false);
		const container = scrollContainerRef.current;
		if (container) {
			container.style.cursor = "grab";
		}
	};

	const handleTouchStart = (e: React.TouchEvent) => {
		const container = scrollContainerRef.current;
		if (!container) return;

		setIsDragging(true);
		setStartX(e.touches[0].pageX - container.offsetLeft);
		setStartScrollLeft(container.scrollLeft);
	};

	const handleTouchMove = (e: React.TouchEvent) => {
		if (!isDragging) return;

		const container = scrollContainerRef.current;
		if (!container) return;

		const x = e.touches[0].pageX - container.offsetLeft;
		const walk = (x - startX) * 2;
		container.scrollLeft = startScrollLeft - walk;
	};

	const handleTouchEnd = () => {
		setIsDragging(false);
	};

	return (
		<BubbleMenu
			editor={editor}
			options={{
				placement: "top",
			}}
			shouldShow={({ editor, state }) => {
				const { selection } = state;
				const { empty } = selection;

				if (!editor.isEditable) {
					return false;
				}

				if (empty) {
					return false;
				}

				if (!isTextSelection(selection)) {
					return false;
				}

				if (editor.isActive("codeBlock")) {
					return false;
				}

				return true;
			}}
		>
			<div className="bg-popover relative max-w-[90vw] overflow-hidden rounded-md border shadow-xl">
				<Toolbar.Root
					ref={scrollContainerRef}
					aria-label={m.editor_bubble_menu_label()}
					className={cn(
						"scrollbar-hide flex h-9 overflow-x-auto rounded-md select-none",
						"cursor-grab active:cursor-grabbing",
					)}
					onMouseDown={handleMouseDown}
					onMouseMove={handleMouseMove}
					onMouseUp={handleMouseUp}
					onMouseLeave={handleMouseLeave}
					onTouchStart={handleTouchStart}
					onTouchMove={handleTouchMove}
					onTouchEnd={handleTouchEnd}
					style={{
						scrollbarWidth: "none", // Firefox
						msOverflowStyle: "none", // IE/Edge
					}}
				>
					<NodeSelector editor={editor} />
					<Toolbar.Separator render={<Separator orientation="vertical" />} />
					<TextButtons editor={editor} />
					<Toolbar.Separator render={<Separator orientation="vertical" />} />
					<TextAlignSelector editor={editor} />
				</Toolbar.Root>
			</div>
		</BubbleMenu>
	);
};
