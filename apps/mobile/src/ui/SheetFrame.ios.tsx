import { BottomSheet, Group, Host, RNHostView } from "@expo/ui/swift-ui";
import {
	frame,
	ignoreSafeArea,
	interactiveDismissDisabled,
	padding,
	presentationBackground,
	presentationDetents,
	presentationDragIndicator,
} from "@expo/ui/swift-ui/modifiers";
import { useEffect, useState } from "react";
import { useKeyboardCover } from "./useKeyboardShown";
import { useRePresent } from "./useRePresent";
import { Platform, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "@/theme";
import { SHEET_PAD_TOP, sheetContentHeight } from "./sheetContext";
import type { SheetFrameProps } from "./types";

/**
 * The SwiftUI sheet. It follows the detent the sheet is at (the person drags
 * between them) and gives the content that detent's height, pinned to the
 * top. Content taller than its detent would be centered by the system and
 * lose its header and footer, so the content is never left to size itself
 * when the sheet has detents. Without detents the sheet fits its content.
 * The keyboard is such a case: the system would move content of a set height
 * up by its height, header first, so the content ignores it and gives up that
 * much height itself. The header and footer stay and the body scrolls.
 * The iPad sheet floats at one height: its medium is half of a sheet sized
 * from the content, too short for a form, so an iPad sheet is always large.
 */
export function SheetFrame({
	visible,
	onClose,
	onDismissed,
	locked = false,
	detents,
	background,
	children,
}: SheetFrameProps) {
	const { space } = useTheme();
	const insets = useSafeAreaInsets();
	const { height } = useWindowDimensions();
	const pad = Platform.OS === "ios" && Platform.isPad;
	const shown: ("medium" | "large")[] | undefined =
		detents?.length && pad ? ["large"] : detents;
	const rest = shown?.includes("medium") ? "medium" : "large";
	const [at, setAt] = useState<"medium" | "large">(rest);
	// Each opening starts at the detent the sheet rests at.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `visible` is the trigger
	useEffect(() => {
		if (visible) setAt(rest);
	}, [visible]);
	const now = shown?.includes(at) ? at : rest;
	const [again, represent] = useRePresent();
	const keyboard = useKeyboardCover();
	// The iPad sheet floats clear of the keyboard or is moved by the system.
	const own = Boolean(shown?.length) && !pad;
	const covered = own ? Math.max(0, keyboard - insets.bottom) : 0;
	// The height at a detent. With the keyboard up a large sheet loses what the
	// keyboard covers, and a medium one is moved up whole, so it keeps its own
	// height plus the home indicator's, which is behind the keyboard now.
	const heightAt = (detent: "medium" | "large") =>
		sheetContentHeight(detent, {
			window: height,
			top: insets.top,
			bottom: insets.bottom,
			pad,
		});
	const content = !shown?.length
		? null
		: covered > 0
			? Math.min(heightAt(now) + insets.bottom, heightAt("large") - covered)
			: heightAt(now);
	return (
		<Host pointerEvents="none" style={{ position: "absolute" }}>
			<BottomSheet
				fitToContents={!shown?.length}
				isPresented={visible && !again}
				onDismiss={onDismissed}
				onIsPresentedChange={(presented) => {
					if (presented) return;
					// A locked sheet is not closed (the swipe is off as well). If the
					// system dismissed it anyway, it is shown again: the sheet never
					// stays "visible" with nothing on screen.
					if (locked) represent();
					else onClose();
				}}
			>
				<Group
					modifiers={[
						frame({
							maxWidth: Number.POSITIVE_INFINITY,
							maxHeight:
								content === null ? undefined : Number.POSITIVE_INFINITY,
							alignment: "topLeading",
						}),
						padding({
							top: SHEET_PAD_TOP,
							leading: space[4],
							trailing: space[4],
							bottom: 0,
						}),
						presentationDragIndicator("visible"),
						...(locked ? [interactiveDismissDisabled()] : []),
						...(shown?.length
							? [
									presentationDetents(shown, {
										selection: now,
										onSelectionChange: (d) =>
											setAt(d === "medium" ? "medium" : "large"),
									}),
								]
							: []),
						presentationBackground(background),
						...(own ? [ignoreSafeArea({ regions: "keyboard" })] : []),
					]}
				>
					<RNHostView matchContents={{ vertical: true }}>
						{children(content === null ? null : content - SHEET_PAD_TOP)}
					</RNHostView>
				</Group>
			</BottomSheet>
		</Host>
	);
}
