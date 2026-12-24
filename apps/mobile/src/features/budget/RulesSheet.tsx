import { useState } from "react";
import { View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";
import { useMoneyText } from "@/features/read/useMoneyText";
import { Note, SheetBody } from "@/features/write/parts";
import { useWriteIds } from "@/features/write/useMoneyWrite";
import { useResetOnOpen } from "@/features/write/useResetOnOpen";
import { noSession, useApi } from "@/features/write/WriteFrame";
import { useLockedReason } from "@/protection/locked";
import { Button } from "@/ui/Button";
import { ListRow } from "@/ui/List";
import { Sheet, type SheetDetent } from "@/ui/Sheet";
import { RuleAddForm } from "./RuleAddForm";
import { applyRuleBody, movedIds, type Rule } from "./rulesBody";
import { type BudgetMonth, envelopeById } from "./source";
import { useSheetRead } from "./useSheetRead";
import { BackButton, WriteForm } from "./WriteSheet";

type Mode =
	| { kind: "list" }
	| { kind: "add" }
	| { kind: "rule"; id: string }
	| { kind: "apply"; id: string };

/** A rule in one sentence: the server's own amounts and percentages, worded. */
export function useRuleSentence(data: BudgetMonth) {
	const t = useTranslations("mobile.budget.rules.sentence");
	const money = useMoneyText();
	const format = useFormatter();
	return (rule: Rule): string => {
		const name =
			envelopeById(data, rule.envelopeId)?.name ?? t("envelopeFallback");
		const a = rule.action;
		if (a.kind === "PERCENT" && a.basisPoints !== null) {
			return t("percent", {
				percent: format.number(a.basisPoints / 10_000, {
					style: "percent",
					maximumFractionDigits: 2,
				}),
				name,
			});
		}
		if (a.kind === "AMOUNT" && a.amount) {
			return t("amount", { amount: money(a.amount), name });
		}
		return t("rest", { name });
	};
}

/**
 * Income rules: what happens when money arrives, in the order the rules run.
 * Pausing, moving or removing a rule never touches money already assigned, so
 * those write at once. Applying a rule to this month's money in does move
 * money: it is previewed and ends in an Undo toast.
 */
export function RulesSheet({
	data,
	visible,
	detent = "large",
	onClose,
	onDone,
}: {
	data: BudgetMonth;
	visible: boolean;
	/** How tall it rests; the registry sets it (sheetRegistry.tsx). */
	detent?: SheetDetent;
	onClose: () => void;
	onDone: () => void;
}) {
	const t = useTranslations("mobile.budget.rules");
	const tc = useTranslations("mobile.common");
	const sentence = useRuleSentence(data);
	// The list still reads; nothing about a rule can change or run.
	const locked = useLockedReason("budget.createRule");
	const [mode, setMode] = useState<Mode>({ kind: "list" });
	const [failed, setFailed] = useState(false);
	const read = useSheetRead(visible, (client) => client.budget.rules());
	const rules = read.status === "ready" ? read.data : [];
	const session = useApi();
	const api = () => session ?? noSession();
	const current =
		mode.kind === "rule" || mode.kind === "apply"
			? (rules.find((r) => r.id === mode.id) ?? null)
			: null;
	const index = current ? rules.findIndex((r) => r.id === current.id) : -1;
	const { idFor, reset } = useWriteIds(
		visible && mode.kind === "apply" ? mode.id : null,
	);

	useResetOnOpen(visible, () => {
		reset();
		setMode({ kind: "list" });
		setFailed(false);
	});

	async function change(run: () => Promise<unknown>) {
		setFailed(false);
		try {
			await run();
			read.reload();
			setMode({ kind: "list" });
		} catch {
			setFailed(true);
		}
	}

	const back = (
		<BackButton label={tc("back")} onPress={() => setMode({ kind: "list" })} />
	);
	const title =
		mode.kind === "add"
			? t("editor.title")
			: current
				? current.name
				: t("title");

	return (
		<Sheet detents={[detent]} onClose={onClose} title={title} visible={visible}>
			<SheetBody>
				{locked ? <Note>{locked}</Note> : null}
				{mode.kind === "add" ? (
					<>
						{back}
						<RuleAddForm
							data={data}
							onAdded={() => read.reload()}
							onClose={() => setMode({ kind: "list" })}
						/>
					</>
				) : mode.kind === "apply" && current ? (
					<>
						{back}
						<WriteForm
							active={visible}
							data={data}
							idempotencyKey={idFor("apply")}
							input={applyRuleBody({
								batchId: idFor("apply"),
								ruleId: current.id,
							})}
							message={() => t("apply.toast", { name: current.name })}
							onClose={() => setMode({ kind: "list" })}
							onDone={onDone}
							preview={(client, body) => client.budget.previewApplyRule(body)}
							submitLabel={t("apply.apply")}
							write={(client, body, key) =>
								client.budget.applyRule(body, {
									context: { idempotencyKey: key },
								})
							}
						>
							<Note>{t("apply.lead")}</Note>
						</WriteForm>
					</>
				) : mode.kind === "rule" && current ? (
					<>
						{back}
						<Note>{sentence(current)}</Note>
						{failed ? <Note tone="attention">{t("error")}</Note> : null}
						<Button
							disabled={locked !== null}
							label={current.active ? t("pause") : t("resume")}
							onPress={() =>
								void change(() =>
									api().budget.updateRule({
										id: current.id,
										active: !current.active,
									}),
								)
							}
						/>
						<Button
							disabled={locked !== null || index <= 0}
							label={t("moveUp")}
							onPress={() => {
								const ids = movedIds(
									rules.map((r) => r.id),
									index,
									-1,
								);
								if (ids) void change(() => api().budget.reorderRules({ ids }));
							}}
							variant="outlined"
						/>
						<Button
							disabled={
								locked !== null || index < 0 || index >= rules.length - 1
							}
							label={t("moveDown")}
							onPress={() => {
								const ids = movedIds(
									rules.map((r) => r.id),
									index,
									1,
								);
								if (ids) void change(() => api().budget.reorderRules({ ids }));
							}}
							variant="outlined"
						/>
						<Button
							disabled={locked !== null}
							label={t("applyAction")}
							onPress={() => setMode({ kind: "apply", id: current.id })}
							variant="outlined"
						/>
						<Button
							disabled={locked !== null}
							label={t("remove")}
							onPress={() =>
								void change(() => api().budget.archiveRule({ id: current.id }))
							}
							variant="text"
						/>
					</>
				) : (
					<>
						{read.status === "error" ? (
							<Note tone="attention">{t("error")}</Note>
						) : null}
						{read.status === "ready" && rules.length === 0 ? (
							<Note>{t("none")}</Note>
						) : null}
						<View>
							{rules.map((r) => (
								<ListRow
									accessibilityLabel={`${r.name}, ${sentence(r)}`}
									key={r.id}
									onPress={() => setMode({ kind: "rule", id: r.id })}
									sub={
										r.active ? sentence(r) : `${sentence(r)}. ${t("paused")}`
									}
									title={r.name}
								/>
							))}
						</View>
						<Button
							disabled={locked !== null}
							label={t("add")}
							onPress={() => setMode({ kind: "add" })}
							variant="outlined"
						/>
					</>
				)}
			</SheetBody>
		</Sheet>
	);
}
