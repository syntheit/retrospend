import { Stack } from "expo-router";
import { type ReactNode, useState } from "react";
import { Platform, View } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { newClientId } from "@/data/ids";
import { useLockedReason } from "@/protection/locked";
import { useTheme } from "@/theme";
import { AddButton } from "@/ui/AddButton";
import { GroupItem, ListGroup } from "@/ui/List";
import { SwitchRow } from "@/ui/SwitchRow";
import { useToast } from "@/ui/Toast";
import { TopBarAction } from "@/ui/TopBarAction";
import { Block, GroupNote, PageState, SettingsPage } from "../settings/parts";
import {
	InviteCodeList,
	type InviteStatus,
	readInviteCodes,
} from "./InviteCodeList";
import { InviteSheet } from "./InviteSheet";
import { adminAccess } from "./rules";
import { detailOf, useAdminRead } from "./useAdminRead";
import { useServerSettings } from "./useServerSettings";

/**
 * The codes, Active or Used, newest first, for the server's (`admin`) or the
 * person's own (`mine`) endpoints. The plus in the bar makes a new code and
 * opens it; tapping a code opens its sheet to copy, share or delete it.
 * `settings` is the Admin's block above the codes.
 */
function InviteCodes({
	scope,
	settings,
}: {
	scope: "admin" | "mine";
	settings?: ReactNode;
}) {
	const t = useTranslations("mobile.admin.invites");
	const { api } = useSession();
	const toast = useToast();
	const { space } = useTheme();
	const mine = scope === "mine";
	// Your own codes come from a route a protected account does not have.
	const locked = useLockedReason("invite-codes.create");
	const [status, setStatus] = useState<InviteStatus>("active");
	const [openId, setOpenId] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);

	const codes = useAdminRead(
		async (client) =>
			mine && locked
				? []
				: readInviteCodes(
						(query) =>
							mine
								? client["invite-codes"].list(query)
								: client.admin.listInviteCodes(query),
						status,
					),
		`${status} ${mine && locked ? "locked" : ""}`,
	);

	async function create() {
		if (!api || creating) return;
		if (mine && locked) return toast.show({ message: locked });
		setCreating(true);
		try {
			const call = { context: { idempotencyKey: newClientId() } };
			const made = mine
				? await api["invite-codes"].create(undefined, call)
				: await api.admin.createInviteCode(undefined, call);
			setStatus("active");
			await codes.reload();
			setOpenId(made.id);
			toast.show({ message: t("created") });
		} catch (error) {
			toast.show({ message: detailOf(error) ?? t("createError") });
		} finally {
			setCreating(false);
		}
	}

	const items = codes.state.status === "ready" ? codes.state.data : null;
	const open = items?.find((code) => code.id === openId) ?? null;

	return (
		<>
			{/* The plus is the bar's: the system glass plus on iOS, the plus icon on Android. */}
			<Stack.Screen
				options={{
					headerRight: () =>
						Platform.OS === "ios" ? (
							<AddButton label={t("create")} onPress={() => void create()} />
						) : (
							<TopBarAction
								icon="Plus"
								id="create"
								label={t("create")}
								onPress={() => {
									if (!creating) void create();
								}}
							/>
						),
				}}
			/>
			<SettingsPage>
				{settings}
				<Block title={t("codes")}>
					{mine && locked ? (
						<GroupNote>{locked}</GroupNote>
					) : (
						<InviteCodeList
							codes={codes}
							mine={mine}
							onOpen={setOpenId}
							onStatus={setStatus}
							status={status}
						/>
					)}
				</Block>
				{settings ? <View style={{ height: space[2] }} /> : null}
			</SettingsPage>
			<InviteSheet
				invite={open}
				key={open?.id ?? "none"}
				mine={mine}
				onChanged={codes.reload}
				onClose={() => setOpenId(null)}
			/>
		</>
	);
}

/** The admin's page: the server's two sign-up switches, then every code. */
function AdminInviteCodes() {
	const t = useTranslations("mobile.admin.invites");
	const settings = useServerSettings();
	if (settings.state.status !== "ready") {
		return (
			<PageState
				failed={settings.state.status === "error"}
				onRetry={() => void settings.reload()}
			/>
		);
	}
	const server = settings.state.data;
	return (
		<InviteCodes
			scope="admin"
			settings={
				<ListGroup form>
					<GroupItem>
						<SwitchRow
							detail={t("requireDetail")}
							label={t("require")}
							onChange={(on) => void settings.save({ inviteOnlyEnabled: on })}
							value={server.inviteOnlyEnabled}
						/>
					</GroupItem>
					<GroupItem>
						<SwitchRow
							detail={t("everyoneDetail")}
							label={t("everyone")}
							onChange={(on) =>
								void settings.save({ allowAllUsersToGenerateInvites: on })
							}
							value={server.allowAllUsersToGenerateInvites}
						/>
					</GroupItem>
				</ListGroup>
			}
		/>
	);
}

/**
 * Invite codes, one screen for both people. An Admin gets the server's
 * sign-up switches and every code (the admin endpoints); anyone else the
 * server lets invite gets their own codes (the invite-codes endpoints). The
 * server decides every call: the role here only picks which endpoints to ask.
 */
export function InviteCodesScreen() {
	const { state } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	return adminAccess(me) === "ok" ? (
		<AdminInviteCodes />
	) : (
		<InviteCodes scope="mine" />
	);
}
