import { useState } from "react";
import { useTranslations } from "use-intl";
import { useMoneyText } from "@/features/read/useMoneyText";
import { minorOf, readAmount } from "@/features/write/amount";
import { Line, Note, useAmountLocale } from "@/features/write/parts";
import type { FormProps } from "@/features/write/WriteFrame";
import { openingOf, useWriteIds } from "@/features/write/writeKeys";
import { AmountField } from "@/ui/AmountField";
import { ChipGroup } from "@/ui/Chip";
import { DateField } from "@/ui/DateField";
import { Segmented } from "@/ui/Segmented";
import {
	type BillRepeat,
	type TargetChoice,
	type TargetInput,
	type TargetMode,
	targetBody,
} from "./moreBodies";
import { useEnvelopeEditDevice } from "./useEnvelopeEditDevice";
import { useEnvelopeEditWrite } from "./useEnvelopeEditWrite";
import { WriteForm } from "./WriteSheet";

const REPEATS: BillRepeat[] = ["MONTHLY", "QUARTERLY", "YEARLY", "ONCE"];

/**
 * An envelope's target: none, a monthly amount (refill it each month, or set
 * that much aside), a bill with a due date, or a savings goal. The dry run
 * shows the target before and after, what the envelope then needs and, when it
 * moves, what the bills still need; the toast undoes it.
 *
 * Under the dev flag, when the server takes envelope edits from the phone, the
 * dry run is the device's and Save queues the edit through the outbox (see
 * `useEnvelopeEditWrite`); without either it is the server's, as ever.
 */
export function TargetForm({ data, envelope, onDone, onClose }: FormProps) {
	const t = useTranslations("mobile.budget.target");
	const money = useMoneyText();
	const locale = useAmountLocale();
	const currency = data.book.currency;
	const now = envelope.target;
	const [choice, setChoice] = useState<TargetChoice>(
		now?.kind === "MONTHLY" || now?.kind === "SAVINGS" || now?.kind === "BILL"
			? now.kind
			: "NONE",
	);
	const [mode, setMode] = useState<TargetMode>(
		now?.mode === "SET_ASIDE" ? "SET_ASIDE" : "REFILL",
	);
	const [repeat, setRepeat] = useState<BillRepeat>("MONTHLY");
	const [due, setDue] = useState("");
	const [draft, setDraft] = useState("");
	const entered = readAmount(draft, locale, currency);
	const minor = minorOf(entered);
	const bodyKey = JSON.stringify({
		id: envelope.id,
		choice,
		mode,
		minor,
		due,
		repeat,
	});
	const { idFor } = useWriteIds(openingOf());
	// Nothing to say yet: no target now and none picked.
	const idle = choice === "NONE" && now === null;
	const built = targetBody({
		id: idFor("target"),
		envelopeId: envelope.id,
		choice,
		mode,
		minor,
		currency,
		dueDate: due,
		repeat,
	});
	const body = idle ? null : built;
	const message = () => t("toast", { name: envelope.name });
	const wire = useEnvelopeEditWrite<TargetInput>({
		device: useEnvelopeEditDevice(true),
		opOf: (b) => ({ kind: "setTarget", body: b }),
		online: {
			preview: (api, b) => api.budget.previewSetTarget(b),
			write: (api, b, key) =>
				api.budget.setTarget(b, { context: { idempotencyKey: key } }),
		},
		inputKey: body ? bodyKey : null,
		title: envelope.name,
		name: envelope.name,
		message,
		onChanged: onDone,
	});
	return (
		<WriteForm
			data={data}
			done={wire.done}
			idempotencyKey={body?.id ?? null}
			input={body}
			message={message}
			onClose={onClose}
			onDone={onDone}
			preview={wire.preview}
			previewKey={wire.mode}
			quiet={wire.quiet}
			submitLabel={t("submit")}
			write={wire.write}
		>
			<ChipGroup
				accessibilityLabel={t("kind.label")}
				onChange={setChoice}
				options={[
					{ value: "MONTHLY", label: t("kind.MONTHLY") },
					{ value: "BILL", label: t("kind.BILL") },
					{ value: "SAVINGS", label: t("kind.SAVINGS") },
					{ value: "NONE", label: t("kind.NONE") },
				]}
				value={choice}
			/>
			{choice === "NONE" ? null : (
				<AmountField
					currency={currency}
					draft={draft}
					entered={entered}
					label={t(
						choice === "MONTHLY"
							? "monthly"
							: choice === "BILL"
								? "billAmount"
								: "goal",
					)}
					onDraftChange={setDraft}
				/>
			)}
			{choice === "MONTHLY" ? (
				<Segmented
					accessibilityLabel={t("mode.label")}
					onChange={setMode}
					options={[
						{ value: "REFILL", label: t("mode.REFILL") },
						{ value: "SET_ASIDE", label: t("mode.SET_ASIDE") },
					]}
					stretch
					value={mode}
				/>
			) : null}
			{choice === "BILL" ? (
				<>
					<DateField label={t("due")} onChange={setDue} value={due} />
					<ChipGroup
						accessibilityLabel={t("repeats")}
						label={t("repeats")}
						onChange={setRepeat}
						options={REPEATS.map((r) => ({
							value: r,
							label: t(`repeat.${r}`),
						}))}
						value={repeat}
					/>
				</>
			) : null}
			{choice === "NONE" ? <Note>{t("noneNote")}</Note> : null}
			<Line
				label={t("now")}
				value={
					now?.amount
						? `${t(`kind.${now.kind}`)}, ${money(now.amount)}`
						: t("noTarget")
				}
			/>
			{now?.kind === "BILL" ? <Note>{t("billNote")}</Note> : null}
			{wire.note ? <Note tone="attention">{wire.note}</Note> : null}
		</WriteForm>
	);
}
