import { BottomSheet, RNHostView } from "@expo/ui";
import { useState } from "react";
import {
	KeyboardAvoidingView,
	Modal,
	Pressable,
	StyleSheet,
	TextInput,
	useWindowDimensions,
	View,
} from "react-native";
import { useLayoutClass } from "@/layout/useLayoutClass";
import { useTheme } from "@/theme";
import { DIALOG_WIDTH, dialogHeight, fillsSheet } from "./sheetContext";
import type { SheetFrameProps } from "./types";

/**
 * The M3 modal bottom sheet (back closes it before the screen). With detents
 * the content takes the room Compose gives it, which the system shrinks for
 * the keyboard, so the footer stays above it and the body scrolls. A sheet
 * that only rests at half is given half a window to lay out in, as the sheet's
 * room is its whole height. Without detents the content sizes itself. Compose
 * hosts React Native views only inside RNHostView; without it they draw but
 * never receive a touch.
 *
 * On a tablet the sheet is a centered form sheet instead, 640 wide over a
 * scrim (the iPad's sheet floats the same way): a plain Modal, closed by back
 * or the sheet's own header, never by a tap on the scrim, so a form with
 * unsaved changes is not lost by a stray touch. Back first puts the keyboard
 * away, then does what the sheet's own way back does, and closes only where
 * there is none. The phone sheet cannot tell Back from a swipe or a tap on the
 * scrim, so on such a step each of them goes one step back.
 */
export function SheetFrame({
	visible,
	onClose,
	onBack,
	locked = false,
	detents,
	background,
	children,
}: SheetFrameProps) {
	const { color, radius, space } = useTheme();
	const { tablet } = useLayoutClass();
	const { height } = useWindowDimensions();
	const fills = fillsSheet(detents);
	// A swipe down cannot be switched off through the universal sheet (the
	// Compose sheet's own `sheetGesturesEnabled` is not passed on), and showing
	// a hidden Compose sheet again by flipping `isPresented` does not work (its
	// hide animation settles after the flip). So a locked sheet the system
	// dismissed is mounted anew: a new key, presented from the start.
	const [epoch, setEpoch] = useState(0);
	if (tablet) {
		return (
			<Modal
				animationType="fade"
				onRequestClose={() => {
					// The modal takes Back with the keyboard up, so one press would
					// close both.
					const typing = TextInput.State.currentlyFocusedInput();
					if (typing) typing.blur();
					else if (!locked) (onBack ?? onClose)();
				}}
				statusBarTranslucent
				transparent
				visible={visible}
			>
				{/* The keyboard takes its room from the dialog, not over it. */}
				<KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
					<Pressable
						accessible={false}
						style={{
							flex: 1,
							alignItems: "center",
							justifyContent: "center",
							backgroundColor: color.scrim,
						}}
					>
						<View
							style={{
								width: DIALOG_WIDTH,
								maxWidth: "100%",
								height: fills ? dialogHeight(height) : undefined,
								maxHeight: "100%",
								overflow: "hidden",
								borderRadius: radius.panel,
								backgroundColor: background,
								// The phone sheet brings these; the content counts on them.
								paddingHorizontal: space[4],
								paddingTop: space[4],
							}}
						>
							{children(fills)}
						</View>
					</Pressable>
				</KeyboardAvoidingView>
			</Modal>
		);
	}
	return (
		<BottomSheet
			containerColor={background}
			isPresented={visible}
			key={epoch}
			// A locked sheet is not closed: not by back, not by a tap on the scrim,
			// and if a swipe took it down anyway it is mounted again, so the sheet
			// never stays "visible" with nothing on screen.
			onDismiss={() => {
				if (!locked && !onBack) return onClose();
				setEpoch((n) => n + 1);
				if (!locked) onBack?.();
			}}
			scrimColor={color.scrim}
			shouldDismissOnBackPress={!locked}
			shouldDismissOnClickOutside={!locked}
			snapPoints={detents?.map((d) => (d === "medium" ? "half" : "full"))}
		>
			<RNHostView matchContents={fills ? false : { vertical: true }}>
				{fills ? (
					// The same views at both heights, so a claim for large moves
					// nothing and loses nothing typed.
					<View style={{ flex: 1 }}>
						<View
							style={
								detents?.includes("large")
									? StyleSheet.absoluteFill
									: { height: Math.round(height / 2) - space[12] }
							}
						>
							{children(true)}
						</View>
					</View>
				) : (
					children(false)
				)}
			</RNHostView>
		</BottomSheet>
	);
}
