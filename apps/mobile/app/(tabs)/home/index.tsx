import { router } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { useDeviceReads } from "@/data/useDeviceEngine";
import { AccountTopBar } from "@/features/account/AccountTopBar";
import { ActivityRow } from "@/features/activity/ActivityRow";
import { mergePending } from "@/features/activity/pending";
import { useHomeRowOps } from "@/features/activity/useHomeRowOps";
import { usePendingRows } from "@/features/activity/usePending";
import { ConverterSheet } from "@/features/currencies/ConverterSheet";
import { isOfVault } from "@/features/entry/issueKinds";
import { useIssueRows } from "@/features/entry/ProtectedIssues";
import { SyncIssues } from "@/features/entry/SyncIssues";
import { useHomeDates } from "@/features/home/dates";
import { Glance } from "@/features/home/Glance";
import { HomeSkeleton } from "@/features/home/HomeSkeleton";
import { NeedsYou } from "@/features/home/NeedsYou";
import { fetchHome, HOME_CACHE, RECENT_COUNT } from "@/features/home/source";
import { useUnreadNotifications } from "@/features/notifications/useUnreadCount";
import { PartialNote } from "@/features/read/PartialNote";
import { useCachedRead } from "@/features/read/useCachedRead";
import { useReloadOnEntryChange } from "@/features/read/useReloadOnEntryChange";
import { entryHref } from "@/layout/detailRoutes";
import { useLayoutClass } from "@/layout/useLayoutClass";
import { useShowConverter } from "@/lib/converter-pref";
import { useTheme } from "@/theme";
import { EmptyState } from "@/ui/EmptyState";
import { ListGroup, SectionHeader, StaleNote } from "@/ui/List";
import { Screen } from "@/ui/Screen";
import { Text } from "@/ui/Text";

export default function HomeScreen() {
	const t = useTranslations("mobile.home");
	const tc = useTranslations("mobile.common");
	const ts = useTranslations("mobile.tabs");
	const tb = useTranslations("mobile.home.topBar");
	const unread = useUnreadNotifications();
	const showConverter = useShowConverter();
	const [converter, setConverter] = useState(false);
	const { space } = useTheme();
	const { columns } = useLayoutClass();
	// Side by side each has half the width, and gives way for the gap. By its
	// width, not by `flex`: Yoga keeps what it once measured as a part's basis
	// (its height in the stack) and would share out the row by that when an
	// iPad is turned, with the second column ending outside the screen.
	const part = columns
		? ({ width: "50%", flexShrink: 1, minWidth: 0 } as const)
		: undefined;
	const dates = useHomeDates();
	const { api } = useSession();
	const device = useDeviceReads();
	const fetch = useMemo(
		() => (api ? fetchHome(api, device) : null),
		[api, device],
	);
	const { state, reload } = useCachedRead(HOME_CACHE, fetch);
	const { ops: rowOps, sheet: recurringSheet } = useHomeRowOps();
	// Entries still waiting on this phone join Recent, as they join Activity.
	const pending = usePendingRows(
		state.status === "ready" && !state.refreshing && state.staleSince === null
			? state.data
			: null,
	);
	const recent = useMemo(
		() =>
			state.status === "ready"
				? mergePending(state.data.recent, pending).items.slice(0, RECENT_COUNT)
				: [],
		[state, pending],
	);
	// The list below the figures says it, in the row of the vault.
	const isSaidBelow = useIssueRows().some(isOfVault);
	const [refreshing, setRefreshing] = useState(false);
	// An entry added, undone or sent from the outbox changes what Home shows.
	useReloadOnEntryChange(reload);

	const refresh = useCallback(async () => {
		setRefreshing(true);
		try {
			await reload();
		} finally {
			setRefreshing(false);
		}
	}, [reload]);

	return (
		<>
			<Screen flush onRefresh={refresh} refreshing={refreshing}>
				{state.status === "ready" ? (
					<View
						style={{
							flexDirection: columns ? "row" : "column",
							gap: columns ? space[6] : 0,
						}}
					>
						{/* Expanded tablets: hero and glance on the left, Needs you and Recent on the right. */}
						<View style={part}>
							<Text
								style={{ paddingHorizontal: space[4], paddingBottom: space[3] }}
								tone="fg2"
							>
								{dates.weekday(state.data.glance.today)}
							</Text>
							<StaleNote since={state.staleSince} />
							{/* Above the figures it warns about. */}
							{isSaidBelow ? null : <PartialNote />}
							<Glance
								approx={state.data.approx}
								glance={state.data.glance}
								owers={state.data.owers}
							/>
							<SyncIssues noted={false} padded />
						</View>
						<View style={part}>
							<NeedsYou list={state.data.needs} />
							<SectionHeader
								actionLabel={t("recent.seeAll")}
								onAction={() => router.navigate("/activity")}
								title={t("recent.title")}
							/>
							{recent.length === 0 ? (
								<EmptyState title={t("recent.empty")} />
							) : (
								<ListGroup>
									{recent.map((item) => (
										<ActivityRow
											item={item}
											key={item.id}
											onOpen={(row) =>
												router.push(
													entryHref(row.id, true, JSON.stringify(row)),
												)
											}
											ops={rowOps}
										/>
									))}
								</ListGroup>
							)}
						</View>
					</View>
				) : state.status === "error" ? (
					<>
						<SyncIssues padded />
						<EmptyState
							actionLabel={tc("retry")}
							detail={t("errorDetail")}
							onAction={() => void refresh()}
							title={t("error")}
						/>
					</>
				) : (
					<HomeSkeleton />
				)}
			</Screen>
			{/* After the scroll view: see ListDetail. */}
			<AccountTopBar
				actions={[
					{
						id: "search",
						icon: "Search",
						label: ts("search"),
						onPress: () => router.push("/home/search"),
					},
					...(showConverter
						? [
								{
									id: "converter",
									icon: "DollarSign" as const,
									label: tb("converter"),
									onPress: () => setConverter(true),
								},
							]
						: []),
					{
						id: "notifications",
						icon: "Bell",
						label:
							unread > 0
								? tb("notificationsUnread", { count: unread })
								: tb("notifications"),
						badge: unread,
						onPress: () => router.push("/home/inbox"),
					},
				]}
				title={t("title")}
			/>
			{recurringSheet}
			{showConverter ? (
				<ConverterSheet
					onClose={() => setConverter(false)}
					visible={converter}
				/>
			) : null}
		</>
	);
}
