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
import { Platform, StyleSheet, View } from "react-native";
import { useTheme } from "@/theme";
import type { SheetFrameProps } from "./types";
import { useKeyboardShown } from "./useKeyboardShown";
import { useRePresent } from "./useRePresent";

/**
 * The SwiftUI sheet. With detents the content takes whatever room the system
 * gives the sheet and lays out inside it; nothing is computed from the window.
 * A sheet is not always the window's: inside the Settings card on iPad it gets
 * the card's height, and the window's safe area under a tab counts the tab
 * bar, which a sheet covers. Without detents the sheet fits its content.
 * The keyboard is the system's to handle: content with no height of its own
 * is given the room above it.
 * The iPad sheet floats at one height: its medium is half of a sheet sized
 * from the content, too short for a form, so an iPad sheet is always large.
 * After a keyboard in portrait and a turn to landscape, SwiftUI goes on
 * keeping its room free in every sheet opened from then on, with no keyboard
 * up: the footer sits mid-card over an empty half. So on iPad the keyboard's
 * room is ignored while there is none.
 */
export function SheetFrame({
	visible,
	onClose,
	onDismissed,
	locked = false,
	holdsSwipe = false,
	detents,
	background,
	children,
}: SheetFrameProps) {
	const { space } = useTheme();
	const pad = Platform.OS === "ios" && Platform.isPad;
	const shown: ("medium" | "large")[] | undefined =
		detents?.length && pad ? ["large"] : detents;
	const fills = Boolean(shown?.length);
	const [again, represent] = useRePresent();
	const keyboard = useKeyboardShown();
	return (
		<Host pointerEvents="none" style={{ position: "absolute" }}>
			<BottomSheet
				fitToContents={!fills}
				isPresented={visible && !again}
				onDismiss={onDismissed}
				onIsPresentedChange={(presented) => {
					if (presented) return;
					// A locked sheet is not closed (the swipe is off as well). If the
					// system dismissed it anyway, it is shown again: the sheet never
					// stays "visible" with nothing on screen.
					if (locked || holdsSwipe) represent();
					if (!locked) onClose();
				}}
			>
				<Group
					modifiers={[
						frame({
							maxWidth: Number.POSITIVE_INFINITY,
							maxHeight: fills ? Number.POSITIVE_INFINITY : undefined,
							alignment: "topLeading",
						}),
						padding({
							top: space[4],
							leading: space[4],
							trailing: space[4],
							bottom: 0,
						}),
						// The keyboard covers from the bottom only, so "top" ignores
						// nothing. The modifier stays in place either way: taking it off
						// would rebuild the content and close the keyboard.
						...(pad
							? [
									ignoreSafeArea({
										regions: "keyboard",
										edges: keyboard ? "top" : "bottom",
									}),
								]
							: []),
						presentationDragIndicator("visible"),
						// Always there, on or off: one more modifier in the list makes
						// SwiftUI build the content anew, and the views of React Native in
						// it then lose their touches (the X, every text button).
						interactiveDismissDisabled(locked || holdsSwipe),
						...(shown?.length ? [presentationDetents(shown)] : []),
						presentationBackground(background),
					]}
				>
					<RNHostView matchContents={fills ? false : { vertical: true }}>
						{fills ? (
							// The inner view is out of the flow, so a long body has no
							// height of its own to push on the sheet with: it gets the
							// sheet's, and scrolls inside it.
							<View style={{ flex: 1 }}>
								<View style={StyleSheet.absoluteFill}>{children(true)}</View>
							</View>
						) : (
							children(false)
						)}
					</RNHostView>
				</Group>
			</BottomSheet>
		</Host>
	);
}
