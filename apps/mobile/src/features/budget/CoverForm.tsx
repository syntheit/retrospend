import { draftFromMinor } from "@retrospend/domain/parse";
import { useEffect, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { useMoneyText } from "@/features/read/useMoneyText";
import { minorOf, readAmount } from "@/features/write/amount";
import { Note, useAmountLocale } from "@/features/write/parts";
import { type FormProps, useApi } from "@/features/write/WriteFrame";
import { openingOf, useWriteIds } from "@/features/write/writeKeys";
import { AmountField } from "@/ui/AmountField";
import { type CoverInput, coverBody } from "./bodies";
import { EnvelopePick, type ExtraPlace } from "./pickers";
import { changesAnything } from "./preview";
import { type CoverOverview, envelopeById } from "./source";
import { useBudgetDevice } from "./useBudgetDevice";
import { useMovementWrite } from "./useMovementWrite";
import { WriteForm } from "./WriteSheet";

const POOL = "pool";

/**
 * Cover an overspent envelope from another place. The server says how much it
 * is over by, where the money can come from and where it suggests (never a
 * goal or a bill by default); the person can change both before Cover.
 * Under the dev flag the dry run and the write are the device's when the
 * server takes budget moves from the phone (see `useMovementWrite`).
 */
export function CoverForm({
	data,
	envelope,
	month,
	onDone,
	onClose,
}: FormProps) {
	const t = useTranslations("mobile.budget.cover");
	const tb = useTranslations("mobile.budget");
	const format = useFormatter();
	const api = useApi();
	const money = useMoneyText();
	const locale = useAmountLocale();
	const currency = data.book.currency;
	const poolName = tb(`pool.${data.toAssign.poolName}`);
	const [overview, setOverview] = useState<CoverOverview | null>(null);
	const [loadFailed, setLoadFailed] = useState(false);
	const [pick, setPick] = useState<string | null>(null);
	const [draft, setDraft] = useState("");

	useEffect(() => {
		if (!api) return;
		let cancelled = false;
		api.budget
			.coverSources({ envelopeId: envelope.id, month })
			.then((result) => {
				if (cancelled) return;
				setOverview(result);
				setPick(result.suggested ? (result.suggested.from ?? POOL) : null);
				setDraft(
					result.need.minor > 0
						? draftFromMinor(result.need.minor, locale, currency)
						: "",
				);
			})
			.catch(() => !cancelled && setLoadFailed(true));
		return () => {
			cancelled = true;
		};
	}, [api, envelope.id, month, locale, currency]);

	const sources = overview?.sources ?? [];
	const nameOf = (from: string | null) =>
		from === null
			? poolName
			: (envelopeById(data, from)?.name ?? t("sourceFallback"));
	const source = sources.find((s) => (s.from ?? POOL) === pick) ?? null;
	const entered = readAmount(draft, locale, currency);
	const minor = minorOf(entered);
	const bodyKey =
		minor === null || !source
			? null
			: JSON.stringify({ from: source.from, minor, month, id: envelope.id });
	const { idFor } = useWriteIds(openingOf());
	const input =
		minor === null || !source
			? null
			: coverBody({
					id: idFor("cover"),
					month,
					envelopeId: envelope.id,
					from: source.from,
					minor,
					currency,
				});

	// What a source can give: its amount, and the due date when it is a bill or a goal.
	const optionDetail = (s: CoverOverview["sources"][number]) => {
		const amount = money(s.available);
		return s.dueDate
			? t("sourceDue", {
					source: amount,
					date: format.dateTime(new Date(`${s.dueDate}T12:00:00Z`), {
						month: "short",
						day: "numeric",
						timeZone: "UTC",
					}),
				})
			: amount;
	};

	// The pool and any source the month no longer lists are places; the rest are envelopes.
	const sourceEnvelopes = sources.flatMap((s) => {
		const found = s.from === null ? null : envelopeById(data, s.from);
		return found ? [found] : [];
	});
	const sourceExtras: ExtraPlace[] = sources
		.filter((s) => s.from === null || !envelopeById(data, s.from))
		.map((s) => ({
			id: s.from ?? POOL,
			name: nameOf(s.from),
			detail: optionDetail(s),
		}));

	const message = () =>
		t("toast", {
			name: envelope.name,
			amount: money({ minor: minor ?? 0, currency }),
			source: nameOf(source?.from ?? null),
		});
	const wire = useMovementWrite<CoverInput>({
		device: useBudgetDevice(true),
		opOf: (body) => ({ kind: "cover", body }),
		online: {
			preview: (client, body) => client.budget.previewCover(body),
			write: (client, body, key) =>
				client.budget.cover(body, { context: { idempotencyKey: key } }),
		},
		inputKey: bodyKey,
		title: envelope.name,
		currency,
		message,
		onChanged: onDone,
	});

	return (
		<WriteForm
			canSave={changesAnything}
			data={data}
			done={wire.done}
			idempotencyKey={input?.id ?? null}
			input={input}
			message={message}
			onClose={onClose}
			onDone={onDone}
			preview={wire.preview}
			previewKey={wire.mode}
			quiet={wire.cap !== null}
			submitLabel={t("submit")}
			write={wire.write}
		>
			<AmountField
				between={wire.cap ? <Note tone="attention">{wire.cap}</Note> : null}
				currency={currency}
				draft={draft}
				entered={entered}
				label={t("amount")}
				onDraftChange={setDraft}
			/>
			{loadFailed ? (
				<Note tone="attention">{t("loadError")}</Note>
			) : !overview ? (
				<Note>{tb("preview.checking")}</Note>
			) : (
				<>
					<Note>
						{overview.need.minor > 0
							? t("lead", {
									name: envelope.name,
									amount: money(overview.need),
								})
							: t("notOver", { name: envelope.name })}
					</Note>
					{sources.length > 0 ? (
						<EnvelopePick
							detailOf={(e) => {
								const s = sources.find((x) => x.from === e.id);
								return s ? optionDetail(s) : "";
							}}
							envelopes={sourceEnvelopes}
							extras={sourceExtras}
							label={t("from")}
							onChange={(id) => id !== null && setPick(id)}
							placeholder={t("pickSource")}
							value={source ? (source.from ?? POOL) : null}
						/>
					) : (
						<Note>{t("noSource")}</Note>
					)}
				</>
			)}
			{wire.note ? <Note tone="attention">{wire.note}</Note> : null}
		</WriteForm>
	);
}
