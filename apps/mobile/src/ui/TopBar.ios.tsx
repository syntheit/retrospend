import { Stack } from "expo-router";
import type { ReactNode } from "react";
import { Platform, View } from "react-native";
import { useTranslations } from "use-intl";
import { useOptionalAddEntry } from "@/features/entry/AddEntryProvider";
import { singleAdd } from "@/layout/destinations";
import { useBarPlan } from "@/layout/useBarPlan";
import { useTheme } from "@/theme";
import { AccountButton } from "./AccountButton";
import { ActionBadge } from "./ActionBadge";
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
 * On an iPad the buttons stand on both sides of the system's tab bar where they
 * do not fit after it, and what does not fit before it goes into the overflow
 * menu (useBarPlan).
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
	const tc = useTranslations("mobile.common");
	const add = useOptionalAddEntry();
	// The iPad has no tab-bar plus (its bar is a top bar that overflows), so
	// the toolbar carries it next to the account button.
	const showAdd = Platform.OS === "ios" && Platform.isPad && add !== null;
	// With the toolbar's plus drawn, a page's own add goes into the overflow.
	const { actions: pageActions, overflow: own } = singleAdd(
		showAdd ? "toolbar" : "floating",
		actions ?? [],
		overflow ?? [],
	);
	const plan = useBarPlan({
		icons: pageActions.length,
		menu: own.length > 0,
		addWord: showAdd ? t("add") : null,
		account: account !== undefined,
	});
	// A list pane has a bar of its own, with no tab bar over it.
	const icons = inPair ? pageActions.length : plan.icons;
	const hidden = pageActions.slice(icons);
	const items = [
		...hidden.map(({ id, label, onPress }) => ({ id, label, onPress })),
		...own,
	];
	// What a hidden button has to say (unread notifications) shows on the menu.
	const telling = hidden.filter((action) => (action.badge ?? 0) > 0);
	const row = (children: ReactNode, gap: number = space[2]) => (
		<View style={{ flexDirection: "row", alignItems: "center", gap }}>
			{children}
		</View>
	);
	const pageAction = pageActions
		.slice(0, icons)
		.map((action) => <TopBarAction key={action.id} {...action} />);
	const addButton = showAdd ? (
		<AddButton
			label={t("add")}
			onPress={() => add?.open("expense")}
			showLabel={plan.word}
		/>
	) : null;
	const menuLabel = [
		overflowLabel ?? (own.length > 0 ? title : tc("more")),
		...telling.map((action) => action.label),
	].join(", ");
	const menu =
		items.length > 0 ? (
			<View>
				<Menu
					accessibilityLabel={menuLabel}
					icon
					items={items}
					label={menuLabel}
				/>
				<ActionBadge
					count={telling.reduce((sum, { badge = 0 }) => sum + badge, 0)}
				/>
			</View>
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
	// An iPad's tab bar lies over the middle of this bar: where the buttons do
	// not fit after it, the page's own go before it.
	const { around } = plan;
	const page = () =>
		row(
			<>
				{pageAction}
				{menu}
			</>,
			plan.tight ? 0 : undefined,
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
