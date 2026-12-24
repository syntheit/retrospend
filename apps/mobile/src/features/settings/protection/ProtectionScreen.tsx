import { useEffect, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { SyncIssues } from "@/features/entry/SyncIssues";
import {
	type ProtectionLifecycle,
	useLifecycle,
} from "@/protection/lifecycle-context";
import { useProtected } from "@/protection/useProtected";
import { useTheme } from "@/theme";
import { ListGroup, ListRow } from "@/ui/List";
import { LoadingIndicator } from "@/ui/LoadingIndicator";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { Block, GroupNote, SettingsPage } from "../parts";
import { LockedList } from "./LockedList";
import { RunSheet } from "./RunSheet";
import { protectionRun } from "./run";
import { useNewKey } from "./useNewKey";
import { useProtectedExport } from "./useProtectedExport";
import { useProtectionRun } from "./useProtectionRun";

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

/** The rows that only a protected account has. */
function OnRows({ lifecycle }: { lifecycle: ProtectionLifecycle }) {
	const t = useTranslations("protection.page");
	const format = useFormatter();
	const { space } = useTheme();
	const status = useSyncStatus(lifecycle);
	const exporter = useProtectedExport();
	const synced = status.lastSyncedAt
		? format.dateTime(new Date(status.lastSyncedAt), {
				dateStyle: "medium",
				timeStyle: "short",
			})
		: t("never");
	return (
		<>
			<ListRow
				sub={status.sync === "ok" ? synced : t(status.sync)}
				title={t("lastSync")}
			/>
			<ListRow
				end={
					<Text tabular tone="fg2">
						{format.number(status.issues)}
					</Text>
				}
				title={t("issues")}
			/>
			{exporter ? (
				<ListRow
					end={exporter.busy ? <LoadingIndicator size={space[6]} /> : undefined}
					onPress={exporter.busy ? undefined : exporter.run}
					title={t("export")}
				/>
			) : null}
		</>
	);
}

/** Advanced protection: its state, what goes with it, and turning it on or off. */
export function ProtectionScreen() {
	const t = useTranslations("protection");
	const lifecycle = useLifecycle();
	const { scope } = useProtectionRun();
	const on = useProtected();
	const newKey = useNewKey();
	// Without the wiring there is nothing to do here: fails closed.
	if (!lifecycle) return null;
	return (
		<>
			<SettingsPage>
				<Block>
					<ListGroup>
						<ListRow
							end={
								<TextAction
									label={on ? t("turnOff.confirm") : t("turnOn.confirm")}
									onPress={() => protectionRun.show(scope, on ? "off" : "on")}
									tone={on ? "danger" : "brand"}
								/>
							}
							sub={on ? t("row.on") : t("row.off")}
							title={t("row.title")}
						/>
						{newKey.open ? (
							<ListRow
								end={
									<TextAction
										label={t("row.makeNewKey")}
										onPress={newKey.open}
									/>
								}
								title={t("page.recoveryKey")}
							/>
						) : null}
						{on ? <OnRows lifecycle={lifecycle} /> : null}
					</ListGroup>
					<GroupNote>{t("enable.what.shared")}</GroupNote>
				</Block>
				{on ? (
					<>
						<SyncIssues padded />
						<Block title={t("locked.title")}>
							<LockedList />
						</Block>
					</>
				) : null}
			</SettingsPage>
			<RunSheet onMakeKey={newKey.open} />
			{newKey.sheet}
		</>
	);
}
