import { useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { newClientId } from "@/data/ids";
import { minorOf, readAmount } from "@/features/write/amount";
import { Note, SaveNote, useAmountLocale } from "@/features/write/parts";
import { useSentWrite } from "@/features/write/useSentWrite";
import { openingOf, useWriteIds } from "@/features/write/writeKeys";
import { type Failed, failureOf, useFailureText } from "@/lib/failure";
import { useTheme } from "@/theme";
import { AmountField } from "@/ui/AmountField";
import { Button } from "@/ui/Button";
import { Segmented } from "@/ui/Segmented";
import { useToast } from "@/ui/Toast";
import { TextField } from "./fields";
import { EnvelopePick } from "./pickers";
import { createRuleBody, type RuleKind } from "./rulesBody";
import { type BudgetMonth, envelopesOf } from "./source";

/**
 * Add an income rule: what happens to money that arrives from now on. It
 * moves no money when it is made, so there is no dry run; the toast takes it
 * back by archiving it again.
 */
export function RuleAddForm({
	data,
	onAdded,
	onClose,
}: {
	data: BudgetMonth;
	onAdded: () => void;
	onClose: () => void;
}) {
	const t = useTranslations("mobile.budget.rules.editor");
	const tp = useTranslations("mobile.budget.pick");
	const tc = useTranslations("mobile.common");
	const tw = useTranslations("mobile.budget.write");
	const { api } = useSession();
	const toast = useToast();
	const say = useFailureText();
	const locale = useAmountLocale();
	const { space } = useTheme();
	const currency = data.book.currency;
	const [name, setName] = useState("");
	const [kind, setKind] = useState<RuleKind>("PERCENT");
	const [percent, setPercent] = useState("");
	const [draft, setDraft] = useState("");
	const [envelopeId, setEnvelopeId] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<Failed>(false);
	const minor = minorOf(readAmount(draft, locale, currency));
	const { idFor } = useWriteIds(openingOf());
	const body = createRuleBody({
		id: idFor("rule"),
		name,
		kind,
		percentText: percent,
		minor,
		currency,
		envelopeId,
	});

	const rule = useSentWrite({
		api,
		typed: JSON.stringify(body),
		onFailed: () => setFailed("error"),
	});

	const isBusy = busy || rule.unsure === "checking";

	async function save() {
		if (busy || rule.isAsking() || !api || !body) return;
		setBusy(true);
		setFailed(false);
		const sent = await rule
			.send(body.id, async (client) =>
				client?.budget.createRule(body, {
					context: { idempotencyKey: body.id },
				}),
			)
			.catch(() => "refused" as const)
			.finally(() => setBusy(false));
		if (sent === "refused") return setFailed("error");
		if (!sent) return;
		if ("later" in sent) await sent.later;
		onAdded();
		toast.show({
			message: rule.wordsOf(t("toast", { name: body.name })),
			undo: {
				label: tc("undo"),
				onUndo: async () => {
					try {
						await api.budget.archiveRule(
							{ id: body.id },
							{ context: { idempotencyKey: newClientId() } },
						);
						toast.show({ message: tw("undone") });
						onAdded();
						return false;
					} catch (error) {
						const failed = failureOf(error);
						toast.show({ message: say(failed, tw("undoError")) });
						return failed;
					}
				},
			},
		});
		onClose();
	}

	return (
		<View style={{ gap: space[4] }}>
			<TextField
				label={t("name")}
				maxLength={64}
				onChangeText={setName}
				value={name}
			/>
			<Segmented
				accessibilityLabel={t("kind")}
				onChange={setKind}
				options={[
					{ value: "PERCENT", label: t("percent") },
					{ value: "AMOUNT", label: t("amount") },
					{ value: "REMAINDER", label: t("rest") },
				]}
				stretch
				value={kind}
			/>
			{kind === "PERCENT" ? (
				<TextField
					label={t("percentLabel")}
					maxLength={6}
					onChangeText={setPercent}
					value={percent}
				/>
			) : null}
			{kind === "AMOUNT" ? (
				<AmountField
					currency={currency}
					draft={draft}
					entered={readAmount(draft, locale, currency)}
					label={t("amountLabel")}
					onDraftChange={setDraft}
				/>
			) : null}
			<EnvelopePick
				envelopes={envelopesOf(data)}
				label={t("goesTo")}
				onChange={setEnvelopeId}
				placeholder={tp("envelope")}
				value={envelopeId}
			/>
			<Note>{t("note")}</Note>
			<SaveNote failed={failed} unsure={rule.unsure} words={tw("error")} />
			<Button
				busy={isBusy}
				disabled={(!body && !rule.canAsk) || isBusy}
				label={isBusy ? tc("saving") : t("add")}
				onPress={() => void save()}
			/>
		</View>
	);
}
