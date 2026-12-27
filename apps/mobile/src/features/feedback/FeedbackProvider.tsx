import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useMemo,
	useState,
} from "react";
import { SHEET_LEAVES_MS } from "@/ui/sheetContext";
import { FeedbackSheet } from "./FeedbackSheet";
import { currentScreen } from "./runtime";
import { captureScreen, discardTempImage } from "./screenshot";

interface FeedbackApi {
	/**
	 * Opens Send feedback. The screen is captured first, so the person can
	 * attach it. Pass `afterSheet` when a sheet is closing as this opens.
	 */
	open: (options?: { afterSheet?: boolean }) => void;
}

const FeedbackContext = createContext<FeedbackApi>({ open: () => undefined });

export function useFeedback(): FeedbackApi {
	return useContext(FeedbackContext);
}

/** Holds the one Send feedback sheet, so any screen can open it. */
export function FeedbackProvider({ children }: { children: ReactNode }) {
	const [state, setState] = useState<{
		visible: boolean;
		captured: string | null;
		screen: string | undefined;
	}>({ visible: false, captured: null, screen: undefined });

	const open = useCallback(async (options?: { afterSheet?: boolean }) => {
		if (options?.afterSheet)
			await new Promise((resolve) => setTimeout(resolve, SHEET_LEAVES_MS));
		// Read after the sheet left: a closing account sheet takes its route with
		// it, and the name has to be of what the picture shows.
		const screen = currentScreen();
		const captured = await captureScreen();
		setState({ visible: true, captured, screen });
	}, []);

	const value = useMemo<FeedbackApi>(
		() => ({ open: (options) => void open(options) }),
		[open],
	);

	return (
		<FeedbackContext.Provider value={value}>
			{children}
			<FeedbackSheet
				captured={state.captured}
				onClose={() => {
					// Sent or left: the capture is no longer needed.
					discardTempImage(state.captured);
					setState((s) => ({ ...s, visible: false, captured: null }));
				}}
				screen={state.screen}
				visible={state.visible}
			/>
		</FeedbackContext.Provider>
	);
}
