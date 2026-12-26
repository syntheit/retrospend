import { requireOptionalNativeModule } from "expo";

export interface SidebarConfig {
	/** Route names that show in the sidebar only, not in the top tab bar. */
	sidebarOnly: string[];
	/** Open the sidebar at launch in landscape only; portrait shows the tab bar with the sidebar toggle. */
	openInLandscape: boolean;
}

interface TabSidebarNative {
	/**
	 * True on iPadOS 26.1 and later with the react-native-screens build this
	 * module knows (the UITab path, where each tab has a placement).
	 */
	isSupported(): boolean;
	configure(config: SidebarConfig): void;
	/** How wide each text is in the system font, for what fits beside the tab bar. A build made before it has none. */
	textWidths?(
		texts: string[],
		size: number,
		weight: "medium" | "regular",
	): number[];
}

/** The iOS module; null on Android, in tests and where it is not built in. */
export const TabSidebar =
	requireOptionalNativeModule<TabSidebarNative>("TabSidebar");
