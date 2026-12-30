import { useEffect, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { rowsOf } from "@/features/entry/issueKinds";
import { useProtectionIssues } from "@/features/entry/ProtectedIssues";
import { SyncIssues } from "@/features/entry/SyncIssues";
import {
	goesOnProtected,
	type ProtectionLifecycle,
	useLifecycle,
} from "@/protection/lifecycle-context";
import { useProtected } from "@/protection/useProtected";
import { useTheme } from "@/theme";
import { ListGroup, ListRow } from "@/ui/List";
import { LoadingIndicator } from "@/ui/LoadingIndicator";
import { Skeleton } from "@/ui/Skeleton";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { Block, GroupNote, SettingsPage } from "../parts";
import { ElsewhereSheet } from "./ElsewhereSheet";
import { LockedList } from "./LockedList";
import { RunSheet } from "./RunSheet";
import { protectionRun } from "./run";
import { TurnOnSheet } from "./TurnOnSheet";
import { useDoubt } from "./useDoubt";
import { useNewKey } from "./useNewKey";
import { useProtectedExport } from "./useProtectedExport";
import { useProtectionRun } from "./useProtectionRun";
import { useProtectionStatus } from "./useProtectionStatus";
import { useTurnedOffElsewhere, useWayOut } from "./useTurnedOffElsewhere";

/** The phone's sync status, read again whenever the lifecycle says it changed. */
function useSyncStatus(lifecycle: ProtectionLifecycle) {
	const [status, setStatus] = useState(() => lifecycle.status());
	useEffect(() => {
		const read = () => setStatus(lifecycle.status());
		read();
		return lifecycle.subscribe(read);
	}, [lifecycle]);
	return status;
}

// Each is a row of the group, so the group draws the line between them: one
// component drawing several would count as one row.
function LastSyncRow({ lifecycle }: { lifecycle: ProtectionLifecycle }) {
	const t = useTranslations("protection.page");
	const format = useFormatter();
	const status = useSyncStatus(lifecycle);
	const synced = status.lastSyncedAt
		? format.dateTime(new Date(status.lastSyncedAt), {
				dateStyle: "medium",
				timeStyle: "short",
			})
		: t("never");
	return (
		<ListRow
			sub={status.sync === "ok" ? synced : t(status.sync)}
			title={t("lastSync")}
		/>
	);
}

function IssuesRow({ lifecycle }: { lifecycle: ProtectionLifecycle }) {
	const t = useTranslations("protection.page");
	const format = useFormatter();
	const status = useSyncStatus(lifecycle);
	// As many as the list has rows: all of the vault is one.
	const issues = useProtectionIssues();
	const merged = issues.length - rowsOf(issues).length;
	return (
		<ListRow
			end={
				<Text tabular tone="fg2">
					{format.number(Math.max(0, status.issues - merged))}
				</Text>
			}
			title={t("issues")}
		/>
	);
}

/**
 * Whether protection is on, with the way to change it. After a run whose end
 * nobody knows it says neither until the server has answered again.
 */
function StateRow({
	known,
	isUnfinished,
	inDoubt,
}: {
	known: boolean;
	/** Its keys are saved and it was never turned on with them: the words of the Security row. */
	isUnfinished: boolean;
	inDoubt: ReturnType<typeof useDoubt>;
}) {
	const t = useTranslations("protection");
	const { scope } = useProtectionRun();
	const { doubt, asking, next, check, isUnread } = inDoubt;
	const elsewhere = useTurnedOffElsewhere() !== null;
	const isAgain = goesOnProtected(useWayOut());
	if (elsewhere)
		return (
			<ListRow
				end={
					<TextAction
						label={t("elsewhere.open")}
						onPress={() => protectionRun.choose(scope, "page")}
					/>
				}
				sub={
					<Text tone="fg3" variant="meta">
						{t(isAgain ? "elsewhere.rowAgain" : "elsewhere.row")}
					</Text>
				}
				title={t("row.title")}
			/>
		);
	// Known on is known; nobody says Off before it was looked at.
	if (isUnread && !known)
		return (
			<ListRow
				sub={<Skeleton shape="line" width="33%" />}
				title={t("row.title")}
			/>
		);
	if (doubt)
		return (
			<ListRow
				end={
					asking ? undefined : next === "check" ? (
						<TextAction label={t("row.checkAgain")} onPress={check} />
					) : (
						<TextAction
							label={t("row.retry")}
							onPress={() => protectionRun.show(scope, doubt.direction)}
						/>
					)
				}
				sub={
					asking ? (
						<Skeleton shape="line" width="33%" />
					) : (
						<Text tone="fg3" variant="meta">
							{t("run.unknown")}
						</Text>
					)
				}
				title={t("row.title")}
			/>
		);
	const [says, does] = known
		? ([t("row.on"), t("turnOff.confirm")] as const)
		: isUnfinished
			? ([t("row.notFinished"), t("row.finish")] as const)
			: ([t("row.off"), t("turnOn.confirm")] as const);
	return (
		<ListRow
			end={
				<TextAction
					label={does}
					onPress={() => protectionRun.show(scope, known ? "off" : "on")}
					tone={known ? "danger" : "brand"}
				/>
			}
			sub={says}
			title={t("row.title")}
		/>
	);
}

/** After a sending that left this phone unprotected: what was refused or is not on the server, and where it is. */
function LeftAfterSending() {
	const t = useTranslations("protection.send");
	const kinds = new Set(useProtectionIssues().map(({ kind }) => kind));
	const isRefused = kinds.has("refused");
	if (!isRefused && !kinds.has("set_aside")) return null;
	return (
		<>
			<Block>
				<GroupNote>{t(isRefused ? "refused" : "lacking")}</GroupNote>
			</Block>
			<SyncIssues padded />
		</>
	);
}

/** Advanced protection: its state, what goes with it, and turning it on or off. */
export function ProtectionScreen() {
	const t = useTranslations("protection");
	const lifecycle = useLifecycle();
	const known = useProtected();
	const { api, baseUrl, state } = useSession();
	const meId = state.status === "signedIn" ? state.me?.id : undefined;
	const read = useProtectionStatus(api, baseUrl, meId);
	const newKey = useNewKey(() => void read.reload());
	const format = useFormatter();
	const inDoubt = useDoubt();
	const { scope } = useProtectionRun();
	const exporter = useProtectedExport();
	const tp = useTranslations("protection.page");
	const { space } = useTheme();
	// Without the wiring there is nothing to do here: fails closed.
	if (!lifecycle) return null;
	return (
		<>
			<SettingsPage>
				<Block>
					<ListGroup>
						<StateRow
							inDoubt={inDoubt}
							isUnfinished={read.status === "unfinished"}
							known={known}
						/>
						{newKey.open && !inDoubt.isSilent ? (
							<ListRow
								end={
									<TextAction
										label={t("row.makeNewKey")}
										onPress={newKey.open}
									/>
								}
								sub={
									read.keyMadeAt
										? t("page.keyMade", {
												date: format.dateTime(new Date(read.keyMadeAt), {
													dateStyle: "medium",
												}),
											})
										: undefined
								}
								title={t("page.recoveryKey")}
							/>
						) : null}
						{/* What this phone knows, so an unconfirmed turn-off hides no export. */}
						{known ? <LastSyncRow lifecycle={lifecycle} /> : null}
						{known ? <IssuesRow lifecycle={lifecycle} /> : null}
						{known && exporter ? (
							<ListRow
								disabled={exporter.blocked}
								end={
									exporter.busy ? (
										<LoadingIndicator size={space[6]} />
									) : undefined
								}
								onPress={exporter.run}
								title={tp("export")}
							/>
						) : null}
					</ListGroup>
					<GroupNote>{t("enable.what.shared")}</GroupNote>
				</Block>
				{known ? (
					<>
						<SyncIssues padded />
						<Block title={t("locked.title")}>
							<LockedList />
						</Block>
					</>
				) : lifecycle.sendOn ? (
					<LeftAfterSending />
				) : null}
			</SettingsPage>
			<TurnOnSheet host="page" onMakeKey={newKey.open} read={read} />
			<RunSheet onMakeKey={newKey.open} />
			<ElsewhereSheet
				host="page"
				onConfirm={() => protectionRun.show(scope, "send")}
			/>
			{newKey.sheet}
		</>
	);
}
