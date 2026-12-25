import { useEffect, useState } from "react";
import { Keyboard, Platform, useWindowDimensions } from "react-native";

/** True while the software keyboard is up: the floating Add button and the tab bar step aside. */
export function useKeyboardShown(): boolean {
	const [shown, setShown] = useState(false);
	useEffect(() => {
		const ios = Platform.OS === "ios";
		const show = Keyboard.addListener(
			ios ? "keyboardWillShow" : "keyboardDidShow",
			() => setShown(true),
		);
		const hide = Keyboard.addListener(
			ios ? "keyboardWillHide" : "keyboardDidHide",
			() => setShown(false),
		);
		return () => {
			show.remove();
			hide.remove();
		};
	}, []);
	return shown;
}

/**
 * How much of the window's bottom the software keyboard covers, 0 while it is
 * away. A sheet with a set height gives that much up, so its footer stays in
 * sight (SheetFrame.ios).
 */
export function useKeyboardCover(): number {
	const { height } = useWindowDimensions();
	const [top, setTop] = useState<number | null>(null);
	useEffect(() => {
		const change = Keyboard.addListener("keyboardWillChangeFrame", (event) =>
			setTop(event.endCoordinates.screenY),
		);
		const hide = Keyboard.addListener("keyboardWillHide", () => setTop(null));
		return () => {
			change.remove();
			hide.remove();
		};
	}, []);
	return top === null ? 0 : Math.max(0, height - top);
}
