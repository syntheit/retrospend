import { useMemo } from "react";
import { Platform, useWindowDimensions } from "react-native";
import { TabSidebar } from "../../modules/tab-sidebar";
import { useTabWords } from "./tabWords";
import { type BarPlan, planBar, roomBeside } from "./topBarRoom";
import { useLayoutClass } from "./useLayoutClass";

/** The size of the words in the tab bar and beside the plus. */
const SIZE = 17;

/** Without the measure (a test, an older build) each letter counts as a wide one. */
const widths = (texts: string[], weight: "medium" | "regular") =>
	TabSidebar?.textWidths?.(texts, SIZE, weight) ??
	texts.map((text) => text.length * SIZE * 0.6);

/**
 * Where a page's buttons go in the iOS navigation bar (topBarRoom). The iPhone,
 * and an iPad window as narrow as one, have the tab bar at the bottom: there
 * they stand together, the plus without its word.
 */
export function useBarPlan(buttons: {
	icons: number;
	menu: boolean;
	/** The word beside the plus; null without a plus. */
	addWord: string | null;
	account: boolean;
}): BarPlan {
	const { width } = useWindowDimensions();
	const { widthClass } = useLayoutClass();
	const { home, activity, budget, wealth, people } = useTabWords();
	const { icons, menu, addWord, account } = buttons;
	const over =
		Platform.OS === "ios" && Platform.isPad && widthClass !== "compact";
	return useMemo(() => {
		if (!over) return { around: false, word: false, icons, tight: false };
		const words = [home, activity, budget, wealth, people];
		const [add = null] = addWord === null ? [] : widths([addWord], "regular");
		return planBar({
			room: roomBeside(width, widths(words, "medium")),
			icons,
			menu,
			addWord: add,
			account,
		});
	}, [
		over,
		width,
		home,
		activity,
		budget,
		wealth,
		people,
		icons,
		menu,
		addWord,
		account,
	]);
}
