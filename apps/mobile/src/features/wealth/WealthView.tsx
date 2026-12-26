import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import Animated from "react-native-reanimated";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { useDeviceReads } from "@/data/useDeviceEngine";
import { AccountTopBar } from "@/features/account/AccountTopBar";
import { currenciesHref } from "@/features/account/places";
import { useOptionalAddEntry } from "@/features/entry/AddEntryProvider";
import { PartialNote } from "@/features/read/PartialNote";
import { useCachedRead } from "@/features/read/useCachedRead";
import { useMoneyText } from "@/features/read/useMoneyText";
import { useReloadOnEntryChange } from "@/features/read/useReloadOnEntryChange";
import { useDataExport } from "@/features/settings/security/useDataExport";
import { useHeaderSearch } from "@/layout/headerSearch";
import { useLayoutClass } from "@/layout/useLayoutClass";
import { useMoneyLocale } from "@/lib/money";
import { useTheme } from "@/theme";
import { EmptyState } from "@/ui/EmptyState";
import { Glyph } from "@/ui/Glyph";
import { ListGroup, SectionHeader, StaleNote } from "@/ui/List";
import { TabPage } from "@/ui/ListDetail";
import { Menu } from "@/ui/Menu";
import { rowEnter, rowExit } from "@/ui/motion";
import { Screen } from "@/ui/Screen";
import { Skeleton, SkeletonRows } from "@/ui/Skeleton";
import { Text } from "@/ui/Text";
import { useToast } from "@/ui/Toast";
import type { MenuItem, TopBarAction } from "@/ui/types";
import { AccountRow } from "./AccountRow";
import { AccountSheets, type SheetTarget } from "./AccountSheets";
import { GroupDot } from "./AllocationBar";
import {
	closedAccounts,
	matchingAccounts,
	movedOrder,
	sectionsOf,
	sortedAccounts,
	unvalued,
} from "./accounts";
import { NetWorthChangeSheet } from "./NetWorthChangeSheet";
import { KeyFigures, NetWorthHero } from "./NetWorthHero";
import { ReorderGrip, ReorderGroup } from "./Reorder";
import { useAccountHref } from "./routes";
import {
	type AccountOrder,
	fetchWealth,
	WEALTH_CACHE,
	type WealthData,
} from "./source";
import { useAccountActions } from "./useAccountActions";

/**
 * The header: Add account as a plain plus and a menu for the rest (Add
 * income, Currencies and rates). Neither is the page's primary action, so
 * neither is filled.
 */
function WealthTopBar({
	onAdd,
	search,
}: {
	onAdd: () => void;
	search: TopBarAction | null;
}) {
	const t = useTranslations("mobile.wealth");
	const failed = useTranslations("mobile.settings.data")("failed");
	const add = useOptionalAddEntry();
	const toast = useToast();
	const exporter = useDataExport();
	const items: MenuItem[] = [
		...(add
			? [
					{
						id: "income",
						label: t("menu.income"),
						onPress: () => add.open("income"),
					},
				]
			: []),
		{
			id: "currencies",
			label: t("menu.currencies"),
			onPress: () => router.push(currenciesHref()),
		},
		{
			id: "export",
			label: t("menu.export"),
			onPress: () => {
				if (exporter.busy) return;
				void exporter.run("wealth").then((ok) => {
					if (!ok) toast.show({ message: failed });
				});
			},
		},
	];
	return (
		<AccountTopBar
			actions={[
				...(search ? [search] : []),
				{
					id: "add",
					icon: "Plus",
					label: t("account.addTitle"),
					onPress: onAdd,
				},
			]}
			overflow={items}
			overflowLabel={t("more")}
			title={t("title")}
		/>
	);
}

/** Closed accounts sit collapsed under one row that opens them. */
function ClosedToggle({
	count,
	open,
	onToggle,
}: {
	count: number;
	open: boolean;
	onToggle: () => void;
}) {
	const t = useTranslations("mobile.wealth");
	const { color, size, space } = useTheme();
	return (
		<Pressable
			accessibilityLabel={`${t("closed.title")}, ${count}`}
			accessibilityRole="button"
			accessibilityState={{ expanded: open }}
			onPress={onToggle}
			style={{
				minHeight: size.touchMin.phone,
				flexDirection: "row",
				alignItems: "center",
				gap: space[2],
				paddingHorizontal: space[4],
				paddingTop: space[4],
			}}
		>
			<View style={{ transform: [{ rotate: open ? "90deg" : "0deg" }] }}>
				<Glyph color={color.fg3} name="ChevronRight" size={size.icon.phone} />
			</View>
			<Text accessibilityRole="header" variant="section">
				{t("closed.title")}
			</Text>
			<Text tabular tone="fg3">
				{count}
			</Text>
			<Text style={{ flex: 1, textAlign: "right" }} tone="fg3" variant="meta">
				{t("closed.notCounted")}
			</Text>
		</Pressable>
	);
}

const SORTS = ["custom", "value", "name", "type", "updated"] as const;

function AccountsList({
	data,
	query,
	order,
	onOrder,
	onSheet,
}: {
	data: WealthData;
	/** What the search bar holds; the groups show the accounts that match. */
	query: string;
	/** The sort and the custom order, saved on the server. */
	order: AccountOrder;
	onOrder: (patch: Partial<AccountOrder>) => void;
	onSheet: (target: SheetTarget) => void;
}) {
	const [showClosed, setShowClosed] = useState(false);
	const theme = useTheme();
	const t = useTranslations("mobile.wealth");
	const hrefOf = useAccountHref();
	const money = useMoneyText();
	const actionsFor = useAccountActions(
		useCallback(
			(action, account) => onSheet({ kind: action, account }),
			[onSheet],
		),
	);
	const locale = useMoneyLocale();
	const accounts = matchingAccounts(data.list.accounts, query);
	const sorted = (list: typeof accounts) =>
		sortedAccounts(list, order.sort, locale, order.order);
	const sections = sectionsOf(accounts).map((s) => ({
		...s,
		accounts: sorted(s.accounts),
	}));
	const closed = sorted(closedAccounts(accounts));
	const rows = (list: typeof accounts, grip = false) =>
		list.map((account, index) => (
			<AccountRow
				account={account}
				actions={actionsFor(account)}
				handle={
					grip ? <ReorderGrip index={index} name={account.name} /> : undefined
				}
				key={account.id}
				onPress={() => router.push(hrefOf(account.id))}
			/>
		));
	const sortItems: MenuItem[] = SORTS.map((mode) => ({
		id: mode,
		label: t(`sort.${mode}`),
		onPress: () => onOrder({ sort: mode }),
		selected: order.sort === mode,
	}));
	if (query.trim() !== "" && accounts.length === 0) {
		return <EmptyState title={t("noMatch")} />;
	}
	const custom = order.sort === "custom";
	return (
		<View>
			<View
				style={{
					paddingHorizontal: theme.size.gutter.phone,
					paddingTop: theme.space[3],
					alignItems: "flex-start",
				}}
			>
				<Menu
					accessibilityLabel={`${t("sort.label")}, ${t(`sort.${order.sort}`)}`}
					chip
					items={sortItems}
					label={t(`sort.${order.sort}`)}
				/>
			</View>
			{sections.map((section) => {
				const group = data.summary.groups.find((g) => g.key === section.group);
				const ids = section.accounts.map((a) => a.id);
				return (
					<View key={section.group}>
						<SectionHeader
							dot={<GroupDot series={group?.series ?? null} />}
							title={t(`groups.${section.group}`)}
							total={
								group?.total
									? money(group.total, {
											sign: section.group === "liabilities" ? "never" : "auto",
										})
									: undefined
							}
						/>
						{custom ? (
							<ReorderGroup
								ids={ids}
								onMove={(from, to) =>
									onOrder({
										order: movedOrder(
											data.list.accounts,
											order.order,
											locale,
											ids,
											from,
											to,
										),
									})
								}
							>
								{(wrapRow) => (
									<ListGroup wrapRow={wrapRow}>
										{rows(section.accounts, true)}
									</ListGroup>
								)}
							</ReorderGroup>
						) : (
							<ListGroup>{rows(section.accounts)}</ListGroup>
						)}
					</View>
				);
			})}
			{closed.length > 0 ? (
				<View>
					<ClosedToggle
						count={closed.length}
						onToggle={() => setShowClosed((open) => !open)}
						open={showClosed}
					/>
					{showClosed ? (
						// The opened section fades in and out (200).
						<Animated.View entering={rowEnter(theme)} exiting={rowExit(theme)}>
							<ListGroup>{rows(closed)}</ListGroup>
						</Animated.View>
					) : null}
				</View>
			) : null}
		</View>
	);
}

/** What shows while Wealth loads: the shape of the hero and a few rows, so nothing jumps. */
function WealthSkeleton() {
	const { space } = useTheme();
	return (
		<View style={{ gap: space[4] }}>
			<View style={{ gap: space[2], padding: space[4] }}>
				<Skeleton shape="line" width="25%" />
				<Skeleton shape="line" width="60%" />
				<Skeleton shape="line" width="45%" />
			</View>
			<SkeletonRows count={6} />
		</View>
	);
}

/**
 * Wealth: net worth with its trend, then the accounts by group. A row opens
 * the account's page; Add account and the menu are in the header. Phone: one
 * column. iPad and wide Android: the hero and chart on one side, the accounts
 * beside them.
 */
export function WealthView() {
	const t = useTranslations("mobile.wealth");
	const tc = useTranslations("mobile.common");
	const { api } = useSession();
	const { barBelow, widthClass } = useLayoutClass();
	const { space } = useTheme();
	const device = useDeviceReads();
	const fetch = useMemo(
		() => (api ? fetchWealth(api, device) : null),
		[api, device],
	);
	const { state, reload } = useCachedRead(WEALTH_CACHE, fetch);
	// An Undo from a toast can land while this screen is already in focus.
	useReloadOnEntryChange(reload);
	const [sheet, setSheet] = useState<SheetTarget | null>(null);
	const [why, setWhy] = useState(false);
	const [query, setQuery] = useState("");
	const headerSearch = useHeaderSearch({
		enabled: !barBelow,
		onChange: setQuery,
		placeholder: t("search"),
	});
	// Each orientation of an iPad has its own search field: a turn starts over.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs on the turn
	useEffect(() => setQuery(""), [barBelow]);
	const [refreshing, setRefreshing] = useState(false);
	const toast = useToast();
	const [saved, setSaved] = useState<AccountOrder | null>(null);
	const serverOrder = state.status === "ready" ? state.data.order : null;
	const order: AccountOrder = saved ??
		serverOrder ?? { sort: "value", order: [] };
	// Saved at once, one after the other so the last change wins; a failed
	// save puts the screen back as it was.
	const queue = useRef<Promise<unknown>>(Promise.resolve());
	const orderRef = useRef(order);
	orderRef.current = order;
	const saveOrder = useCallback(
		(patch: Partial<AccountOrder>) => {
			const before = orderRef.current;
			const next = { ...before, ...patch };
			orderRef.current = next;
			setSaved(next);
			queue.current = queue.current.then(async () => {
				try {
					await api?.accounts.setOrder(patch);
					void reload();
				} catch {
					orderRef.current = before;
					setSaved(before);
					toast.show({ message: t("sort.failed") });
				}
			});
		},
		[api, reload, toast, t],
	);
	const refresh = useCallback(async () => {
		setRefreshing(true);
		await reload();
		setRefreshing(false);
	}, [reload]);

	const hasAccounts =
		state.status === "ready" && state.data.list.accounts.length > 0;
	const title = (
		<WealthTopBar
			onAdd={() => setSheet({ kind: "add", account: null })}
			search={hasAccounts ? headerSearch.action : null}
		/>
	);
	const search = hasAccounts
		? {
				value: query,
				onChange: setQuery,
				placeholder: t("search"),
				ref: headerSearch.ref,
			}
		: undefined;
	if (state.status === "loading")
		return (
			<TabPage bar={title}>
				<Screen flush>
					<PartialNote />
					<WealthSkeleton />
				</Screen>
			</TabPage>
		);
	if (state.status === "error")
		return (
			<TabPage bar={title}>
				<Screen>
					<PartialNote />
					<EmptyState
						actionLabel={tc("retry")}
						detail={t("errorDetail")}
						onAction={() => void reload()}
						title={t("error")}
					/>
				</Screen>
			</TabPage>
		);

	const data = state.data;
	const home = data.list.home;
	const sheets = (
		<AccountSheets
			home={home}
			onDone={() => void reload()}
			onTarget={setSheet}
			target={sheet}
		/>
	);
	if (data.list.accounts.length === 0) {
		return (
			<>
				<TabPage bar={title}>
					<Screen onRefresh={refresh} refreshing={refreshing}>
						<PartialNote />
						<EmptyState
							actionLabel={t("account.addTitle")}
							detail={t("emptyDetail")}
							onAction={() => setSheet({ kind: "add", account: null })}
							title={t("empty")}
						/>
					</Screen>
				</TabPage>
				{sheets}
			</>
		);
	}
	const missing = unvalued(data.list.accounts).length;
	const change = data.netWorth.change;
	const hero = (
		<View style={{ gap: space[2] }}>
			<StaleNote since={state.staleSince} />
			<PartialNote />
			{missing > 0 ? (
				<Text
					style={{ paddingHorizontal: space[4] }}
					tone="attention"
					variant="small"
				>
					{t("missingRates", { count: missing })}
				</Text>
			) : null}
			<NetWorthHero
				netWorth={data.netWorth}
				onChange={() => setWhy(true)}
				summary={data.summary}
			/>
			<KeyFigures summary={data.summary} />
		</View>
	);
	return (
		<>
			{headerSearch.view(
				<Screen flush>
					<AccountsList
						data={data}
						onOrder={saveOrder}
						onSheet={setSheet}
						order={order}
						query={query}
					/>
				</Screen>,
			)}
			<TabPage bar={title} search={search}>
				<Screen flush onRefresh={refresh} refreshing={refreshing}>
					{widthClass === "compact" ? (
						<>
							{hero}
							<AccountsList
								data={data}
								onOrder={saveOrder}
								onSheet={setSheet}
								order={order}
								query={query}
							/>
						</>
					) : (
						<View style={{ flexDirection: "row", gap: space[6] }}>
							<View style={{ flex: 1 }}>{hero}</View>
							<View style={{ flex: 1 }}>
								<AccountsList
									data={data}
									onOrder={saveOrder}
									onSheet={setSheet}
									order={order}
									query={query}
								/>
							</View>
						</View>
					)}
				</Screen>
			</TabPage>
			{change ? (
				<NetWorthChangeSheet
					change={change}
					onClose={() => setWhy(false)}
					visible={why}
				/>
			) : null}
			{sheets}
		</>
	);
}
