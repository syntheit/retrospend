import type { RetrospendClient } from "@retrospend/api-client";
import { useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { newClientId } from "@/data/ids";
import { GroupItem, ListGroup, ListRow } from "@/ui/List";
import { SwitchRow } from "@/ui/SwitchRow";
import { Text } from "@/ui/Text";
import { useToast } from "@/ui/Toast";
import { Block, PageState, PickerRow, SettingsPage } from "../settings/parts";
import { importJobChoices } from "./rules";
import { quotaChoices } from "./serverRules";
import { detailOf, useAdminRead } from "./useAdminRead";
import { useServerSettings } from "./useServerSettings";

type AiPatch = Parameters<RetrospendClient["admin"]["updateAiSettings"]>[0];
type Privacy = "minimal" | "anonymized" | "full";

/**
 * Server settings: the feature switches, the audit log's detail, how many
 * imports run at once, and which AI the server uses. Every change saves at
 * once and says so in a toast. Email has its own switch and a test message to
 * your own address; AI has the token quotas. Sign-up and invite codes are on
 * their own page, backups on the server page.
 */
export function ServerSettingsScreen() {
	const t = useTranslations("mobile.admin.settings");
	const ta = useTranslations("mobile.admin");
	const { api } = useSession();
	const toast = useToast();
	const format = useFormatter();
	const [testing, setTesting] = useState(false);
	const server = useServerSettings();
	const ai = useAdminRead((client) => client.admin.getAiSettings());

	async function saveAi(change: AiPatch) {
		if (!api) return;
		ai.patch((current) => ({ ...current, ...change }));
		try {
			const saved = await api.admin.updateAiSettings(change, {
				context: { idempotencyKey: newClientId() },
			});
			ai.patch(() => saved);
			toast.show({ message: ta("saved") });
		} catch (error) {
			toast.show({ message: detailOf(error) ?? ta("saveError") });
			await ai.reload();
		}
	}

	async function sendTest() {
		if (!api || testing) return;
		setTesting(true);
		try {
			await api.admin.sendTestEmail(undefined, {
				context: { idempotencyKey: newClientId() },
			});
			toast.show({ message: t("testSent") });
		} catch (error) {
			toast.show({ message: detailOf(error) ?? t("testFailed") });
		} finally {
			setTesting(false);
		}
	}

	if (server.state.status !== "ready" || ai.state.status !== "ready") {
		return (
			<PageState
				failed={server.state.status === "error" || ai.state.status === "error"}
				onRetry={() => {
					void server.reload();
					void ai.reload();
				}}
			/>
		);
	}
	const s = server.state.data;
	const a = ai.state.data;

	return (
		<SettingsPage>
			<Block title={t("features")}>
				<ListGroup form>
					<GroupItem>
						<SwitchRow
							detail={t("feedbackDetail")}
							label={t("feedback")}
							onChange={(on) => void server.save({ enableFeedback: on })}
							value={s.enableFeedback}
						/>
					</GroupItem>
					<GroupItem>
						<SwitchRow
							detail={t("webhooksDetail")}
							label={t("webhooks")}
							onChange={(on) =>
								void server.save({ webhooksAllowPrivateTargets: on })
							}
							value={s.webhooksAllowPrivateTargets}
						/>
					</GroupItem>
				</ListGroup>
			</Block>
			<Block title={t("email")}>
				<ListGroup form>
					<GroupItem>
						<SwitchRow
							detail={t("emailDetail")}
							label={t("emailSwitch")}
							onChange={(on) => void server.save({ enableEmail: on })}
							value={s.enableEmail}
						/>
					</GroupItem>
					<ListRow
						disabled={testing}
						onPress={() => void sendTest()}
						title={testing ? t("testSending") : t("testSend")}
					/>
				</ListGroup>
			</Block>
			<Block title={t("limits")}>
				<ListGroup form>
					<PickerRow<Privacy>
						label={t("audit")}
						onChange={(value) => void server.save({ auditPrivacyMode: value })}
						options={[
							{ value: "minimal", label: t("auditMinimal") },
							{ value: "anonymized", label: t("auditAnonymized") },
							{ value: "full", label: t("auditFull") },
						]}
						sub={t(`auditDetail.${s.auditPrivacyMode}`)}
						value={s.auditPrivacyMode}
					/>
					<PickerRow
						label={t("imports")}
						onChange={(value) =>
							void server.save({ maxConcurrentImportJobs: Number(value) })
						}
						options={importJobChoices(s.maxConcurrentImportJobs).map((n) => ({
							value: String(n),
							label: String(n),
						}))}
						sub={t("importsDetail")}
						value={String(s.maxConcurrentImportJobs)}
					/>
				</ListGroup>
			</Block>
			<Block title={t("ai")}>
				<ListGroup form>
					<PickerRow<"LOCAL" | "EXTERNAL">
						label={t("aiMode")}
						onChange={(value) => void saveAi({ defaultAiMode: value })}
						options={[
							{ value: "LOCAL", label: t("aiLocal") },
							{ value: "EXTERNAL", label: t("aiExternal") },
						]}
						value={a.defaultAiMode}
					/>
					<PickerRow<"WHITELIST" | "BLACKLIST">
						label={t("aiAccess")}
						onChange={(value) => void saveAi({ externalAiAccessMode: value })}
						options={[
							{ value: "WHITELIST", label: t("aiAllowList") },
							{ value: "BLACKLIST", label: t("aiBlockList") },
						]}
						sub={t(
							a.externalAiAccessMode === "WHITELIST"
								? "aiAllowListDetail"
								: "aiBlockListDetail",
						)}
						value={a.externalAiAccessMode}
					/>

					{(
						[
							["monthlyAiTokenQuota", "quotaTotal"],
							["monthlyLocalAiTokenQuota", "quotaLocal"],
							["monthlyExternalAiTokenQuota", "quotaExternal"],
						] as const
					).map(([field, label]) => (
						<PickerRow
							key={field}
							label={t(label)}
							onChange={(value) => void saveAi({ [field]: Number(value) })}
							options={quotaChoices(a[field]).map((n) => ({
								value: String(n),
								label: n === 0 ? t("quotaNone") : format.number(n),
							}))}
							value={String(a[field])}
						/>
					))}
					<ListRow
						end={
							<Text tone="fg2">
								{a.openRouterConfigured ? t("keySet") : t("keyNotSet")}
							</Text>
						}
						title={t("aiKey")}
					/>
				</ListGroup>
			</Block>
		</SettingsPage>
	);
}
