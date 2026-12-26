import { useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { newClientId } from "@/data/ids";
import { useDeviceReads } from "@/data/useDeviceEngine";
import { AccountTopBar } from "@/features/account/AccountTopBar";
import { SyncIssues } from "@/features/entry/SyncIssues";
import { useCachedRead } from "@/features/read/useCachedRead";
import { useReloadOnEntryChange } from "@/features/read/useReloadOnEntryChange";
import { useLayoutClass } from "@/layout/useLayoutClass";
import { GALLERY_ENABLED } from "@/lib/flags";
import { EmptyState } from "@/ui/EmptyState";
import { TabPage } from "@/ui/ListDetail";
import { Screen } from "@/ui/Screen";
import { SkeletonRows } from "@/ui/Skeleton";
import { BudgetBody } from "./BudgetBody";
import { BudgetSheets, type OpenSheet } from "./BudgetSheets";
import { devSheet } from "./devSheet";
import { EnvelopeInspector, INSPECTOR_MIN_WIDTH } from "./EnvelopeInspector";
import { useManageItems } from "./ManageList";
import { monthInfo } from "./months";
import { SetupSheet } from "./SetupSheet";
import {
	BUDGET_CACHE_KEEP,
	BUDGET_CACHE_PREFIX,
	budgetCache,
	envelopeById,
	fetchBudget,
} from "./source";

/**
 * The Budget tab: the month's verdict, the envelopes by group, and the sheets
 * that change them. Reads come from the phone's cache first; money writes go
 * through the server's preview and end in an Undo toast, so they need the
 * network.
 */
export function BudgetView() {
	const t = useTranslations("mobile.budget");
	const common = useTranslations("mobile.common");
	const { api } = useSession();
	const { widthClass, columns } = useLayoutClass();
	const [inspectedId, setInspectedId] = useState<string | null>(null);
	const [paneWidth, setPaneWidth] = useState(0);
	// null is the current month; a number is a month the person stepped to.
	const [selected, setSelected] = useState<number | null>(null);
	const [seenOpen, setSeenOpen] = useState<number | null>(null);
	const [sheet, setSheet] = useState<OpenSheet | null>(null);
	const [setupOpen, setSetupOpen] = useState(false);
	const [refreshing, setRefreshing] = useState(false);

	const device = useDeviceReads();
	const fetch = useMemo(
		() => (api ? fetchBudget(api, selected, device) : null),
		[api, selected, device],
	);
	const { state, reload } = useCachedRead(budgetCache(selected), fetch, {
		prefix: BUDGET_CACHE_PREFIX,
		keep: BUDGET_CACHE_KEEP,
	});
	// An expense added, undone or sent from the outbox moves every envelope.
	useReloadOnEntryChange(reload);

	const data = state.status === "ready" ? state.data.month : null;
	useEffect(() => {
		if (data?.month.state === "OPEN") setSeenOpen(data.month.key);
	}, [data]);

	const info = data
		? monthInfo(data.month, data.book.startMonth, seenOpen)
		: null;
	const overflow = useManageItems(
		data && info && !data.book.paused
			? { kind: info.kind, isDebtBook: data.book.style === "DEBT_PAYOFF" }
			: null,
		setSheet,
	);

	// Gallery builds only: the screenshot tour names a sheet in the route.
	const { sheet: devName } = useLocalSearchParams<{ sheet?: string }>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: opens once per route change
	useEffect(() => {
		if (GALLERY_ENABLED && devName === "setup") setSetupOpen(true);
		if (GALLERY_ENABLED && devName && data) setSheet(devSheet(devName, data));
	}, [devName, data !== null]);

	// Expanded tablets: a row tap fills the inspector beside the table instead
	// of opening the envelope sheet; its actions open the same forms.
	// It needs room for the table beside it (an iPad with its sidebar open has
	// about 900 wide, too narrow for both), so it waits for the measured width.
	const inspect = columns && paneWidth >= INSPECTOR_MIN_WIDTH;
	const inspected =
		inspect && data && inspectedId ? envelopeById(data, inspectedId) : null;
	const open = (next: OpenSheet) =>
		inspect && next.kind === "envelope" && next.mode === "overview"
			? setInspectedId(next.id)
			: setSheet(next);

	const bar = (
		<AccountTopBar
			overflow={overflow}
			overflowLabel={t("manage.title")}
			title={t("title")}
		/>
	);
	return (
		<>
			<TabPage bar={bar}>
				<View
					onLayout={(event) => setPaneWidth(event.nativeEvent.layout.width)}
					style={{ flex: 1, flexDirection: "row" }}
				>
					<View style={{ flex: 1 }}>
						<Screen
							flush
							onRefresh={() => {
								setRefreshing(true);
								void reload().finally(() => setRefreshing(false));
							}}
							refreshing={refreshing}
						>
							{state.status === "loading" ? (
								<SkeletonRows count={6} />
							) : state.status === "error" ? (
								<>
									<SyncIssues padded />
									<EmptyState
										actionLabel={common("retry")}
										detail={t("errorDetail")}
										onAction={() => void reload()}
										title={t("error")}
									/>
								</>
							) : !data || !info ? (
								<>
									{/* The budget may be the record that cannot be read. */}
									<SyncIssues padded />
									<EmptyState
										actionLabel={t("setup.open")}
										detail={t("noBudgetDetail")}
										onAction={() => setSetupOpen(true)}
										title={t("noBudget")}
									/>
								</>
							) : data.book.paused ? (
								<EmptyState
									actionLabel={t("resume")}
									detail={t("pausedDetail")}
									onAction={() =>
										void api?.budget
											.resume(
												{},
												{ context: { idempotencyKey: newClientId() } },
											)
											.then(() => reload())
											.catch(() => undefined)
									}
									title={t("paused")}
								/>
							) : (
								<BudgetBody
									bounds={info.bounds}
									data={data}
									kind={info.kind}
									onOpen={open}
									onSelectMonth={setSelected}
									payoff={state.data.payoff}
									stale={state.staleSince}
									wide={widthClass !== "compact"}
								/>
							)}
						</Screen>
					</View>
					{inspect && data && info && !data.book.paused ? (
						<EnvelopeInspector
							data={data}
							envelope={inspected}
							kind={info.kind}
							onMode={(mode) =>
								inspected &&
								setSheet({ kind: "envelope", id: inspected.id, mode })
							}
						/>
					) : null}
				</View>
			</TabPage>
			<SetupSheet
				onClose={() => setSetupOpen(false)}
				onDone={() => void reload()}
				visible={setupOpen}
			/>
			{data && info && !data.book.paused ? (
				<BudgetSheets
					data={data}
					kind={info.kind}
					onClose={() => setSheet(null)}
					onDone={() => void reload()}
					onOpen={setSheet}
					sheet={sheet}
				/>
			) : null}
		</>
	);
}
