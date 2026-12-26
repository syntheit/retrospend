import { Stack } from "expo-router";
import type { ReactNode } from "react";
import { Platform, View } from "react-native";
import { useTranslations } from "use-intl";
import { useOptionalAddEntry } from "@/features/entry/AddEntryProvider";
import { singleAdd } from "@/layout/destinations";
import { useLayoutClass } from "@/layout/useLayoutClass";
import { useTheme } from "@/theme";
import { AccountButton } from "./AccountButton";
import { AddButton } from "./AddButton";
import { useInPair } from "./ListDetail";
import { Menu } from "./Menu";
import { PaneBar } from "./PaneBar";
import { TopBarAction } from "./TopBarAction";
import type { TopBarProps } from "./types";

/**
 * iOS navigation bar: the system large title (Liquid Glass bar material on
 * iOS 26) with the page's icon actions, overflow menu and the account button trailing it. Render it inside a screen. In
 * a list-detail pair the native bar would span both panes, so it is hidden and
 * the list pane draws this title and toolbar itself (ListDetail's `bar`).
 * On an iPad in portrait the buttons stand on both sides of the system's tab bar.
 */
export function TopBar({
	title,
	actions,
	overflow,
	overflowLabel,
	account,
	accountLabel,
	onAccountPress,
}: TopBarProps) {
	const t = useTranslations("mobile.composer");
	const { space } = useTheme();
	const inPair = useInPair();
	const { columns, widthClass } = useLayoutClass();
	const add = useOptionalAddEntry();
	// The iPad has no tab-bar plus (its bar is a top bar that overflows), so
	// the toolbar carries it next to the account button.
	const showAdd = Platform.OS === "ios" && Platform.isPad && add !== null;
	// With the toolbar's plus drawn, a page's own add goes into the overflow.
	const { actions: pageActions, overflow: items } = singleAdd(
		showAdd ? "toolbar" : "floating",
		actions ?? [],
		overflow ?? [],
	);
	const row = (children: ReactNode, gap: number = space[2]) => (
		<View style={{ flexDirection: "row", alignItems: "center", gap }}>
			{children}
		</View>
	);
	const pageAction = pageActions.map((action) => (
		<TopBarAction key={action.id} {...action} />
	));
	const addButton = showAdd ? (
		<AddButton
			label={t("add")}
			onPress={() => add?.open("expense")}
			// The word fits beside the plus from expanded; in the portrait tab bar row it is the plus alone.
			showLabel={columns}
		/>
	) : null;
	const menu =
		items.length > 0 ? (
			<Menu
				accessibilityLabel={overflowLabel ?? title}
				icon
				items={items}
				label={overflowLabel ?? title}
			/>
		) : null;
	const accountButton = account ? (
		<AccountButton
			face={account}
			label={accountLabel ?? title}
			onPress={onAccountPress}
		/>
	) : null;
	const hasPage = pageActions.length > 0 || menu !== null;
	const hasGlobal = addButton !== null || accountButton !== null;
	const all = () =>
		row(
			<>
				{pageAction}
				{addButton}
				{menu}
				{accountButton}
			</>,
		);
	if (inPair) {
		return (
			<>
				<Stack.Screen options={{ headerShown: false }} />
				<PaneBar
					title={title}
					trailing={hasPage || hasGlobal ? all() : undefined}
				/>
			</>
		);
	}
	// A portrait iPad's tab bar lies over the middle of this bar. Beside it is
	// room for two buttons, so the page's own go before it and Add and the
	// account button after it.
	const around =
		Platform.OS === "ios" && Platform.isPad && widthClass === "medium";
	const three = pageActions.length + (menu ? 1 : 0) > 2;
	const page = () =>
		row(
			<>
				{pageAction}
				{menu}
			</>,
			// Three (Home with the converter) fit only side by side.
			three ? 0 : undefined,
		);
	const everywhere = () =>
		row(
			<>
				{addButton}
				{accountButton}
			</>,
		);
	return (
		<Stack.Screen
			options={{
				title,
				headerLargeTitle: true,
				headerShadowVisible: false,
				headerLeft: around && hasPage ? page : undefined,
				// The page's buttons stand beside a back button, never in its place.
				headerBackVisible: true,
				headerRight: around
					? hasGlobal
						? everywhere
						: undefined
					: hasPage || hasGlobal
						? all
						: undefined,
			}}
		/>
	);
}
