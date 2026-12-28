import type { TargetFigure } from "@retrospend/engine/device";
import { useTranslations } from "use-intl";
import { useHomeDates } from "@/features/home/dates";
import { useMoneyText } from "@/features/read/useMoneyText";
import { figureLines } from "@/features/write/figures";
import { useFigureLabel } from "@/features/write/useFigureLabel";
import type { PreviewStatus } from "@/features/write/useMoneyWrite";
import { saidOf, useFailureText } from "@/lib/failure";
import { ChangeList, type ChangeRow } from "@/ui/ChangeList";
import { Text } from "@/ui/Text";
import { type EditLine, editIn } from "./envelopePreview";
import { envelopeMoves, hiddenFor, keepsClosedMonths } from "./preview";
import { type BudgetMonth, type BudgetPreview, envelopeById } from "./source";

/**
 * The rows of a budget write's dry run, laid out like the web's block: each
 * envelope's Left, then every figure that moved (the pool, Left to spend,
 * Left in your limits, what the budget holds...), plus what was checked and
 * stays and what could not be checked. Nothing is added up here; every amount
 * is a field of the preview.
 */
export function useChangeRows(
	preview: BudgetPreview | null,
	data: BudgetMonth | null,
	envelopeName?: string,
) {
	const t = useTranslations("mobile.budget");
	const tg = useTranslations("mobile.budget.editEnvelope");
	const money = useMoneyText();
	const dates = useHomeDates();
	const label = useFigureLabel({
		poolName: t(`pool.${data?.toAssign.poolName ?? "NOT_PLANNED_YET"}`),
		envelopeName,
	});
	const side = (value: { minor: number; currency: string } | null) =>
		value ? money(value) : t("preview.notAvailable");
	const pair = (
		before: { minor: number; currency: string } | null,
		after: { minor: number; currency: string } | null,
	) => t("preview.beforeAfter", { before: side(before), after: side(after) });

	const moves = preview ? envelopeMoves(preview) : [];
	const lines = preview ? figureLines(preview, hiddenFor(moves)) : null;
	const rows: ChangeRow[] = [];
	// An envelope edit's own changes come first: its target, name or group, what it needs, what the bills need.
	const edit = editIn(preview);
	const editName =
		(data && edit.envelopeId
			? envelopeById(data, edit.envelopeId)?.name
			: undefined) ?? t("preview.envelopeFallback");
	const groupName = (id: string | null) =>
		id === null
			? tg("noGroup")
			: (data?.groups.find((g) => g.id === id)?.name ?? t("preview.group"));
	const target = (f: TargetFigure) => {
		if (f.kind === "NONE") return t("target.noTarget");
		return [
			t(`target.kind.${f.kind}`),
			f.mode ? t(`target.mode.${f.mode}`) : null,
			f.amount ? money(f.amount) : null,
			f.dueDate ? dates.short(f.dueDate) : null,
		]
			.filter(Boolean)
			.join(", ");
	};
	const sentence = (line: EditLine): [string, string] => {
		switch (line.kind) {
			case "target":
				return [
					t("preview.targetOf", { name: editName }),
					t("preview.beforeAfter", {
						before: target(line.before),
						after: target(line.after),
					}),
				];
			case "need":
				return [
					t("preview.needOf", { name: editName }),
					pair(line.before, line.after),
				];
			case "billsShort":
				return [t("preview.billsShort"), pair(line.before, line.after)];
			case "name":
				return [
					t("preview.name"),
					t("preview.beforeAfter", {
						before: line.before,
						after: line.after,
					}),
				];
			case "group":
				return [
					t("preview.group"),
					t("preview.beforeAfter", {
						before: groupName(line.before),
						after: groupName(line.after),
					}),
				];
		}
	};
	for (const line of edit.lines) {
		const [text, value] = sentence(line);
		rows.push({
			key: `edit:${line.kind}`,
			label: text,
			value,
			spoken: `${text}, ${value}`,
		});
	}
	for (const move of moves) {
		if (move.before.minor === move.after.minor) continue;
		const name =
			(data ? envelopeById(data, move.id)?.name : undefined) ??
			t("preview.envelopeFallback");
		const text = t("preview.leftOf", { name });
		const value = pair(move.before, move.after);
		rows.push({
			key: `e:${move.id}`,
			label: text,
			value,
			spoken: `${text}, ${value}`,
		});
	}
	for (const change of lines?.changes ?? []) {
		const name = label(change.id).name;
		const value = pair(change.before, change.after);
		rows.push({
			key: change.key,
			label: name,
			value,
			spoken: `${name}, ${value}`,
		});
	}
	return {
		rows,
		stays: (lines?.stays ?? []).map((id) => label(id).inline),
		unavailable: (lines?.unavailable ?? []).map((id) => label(id).inline),
	};
}

/**
 * The server's dry run of a budget write as the full block: every row that
 * moved, what stays and what could not be checked.
 */
export function BudgetChanges({
	status,
	preview,
	data,
	envelopeName,
}: {
	status: PreviewStatus;
	preview: BudgetPreview | null;
	/** Null before there is a budget (set up): no envelope names. */
	data: BudgetMonth | null;
	/** The one envelope a write moves whose answer lists none: its Left shows under this name. */
	envelopeName?: string;
}) {
	const { rows, stays, unavailable } = useChangeRows(
		preview,
		data,
		envelopeName,
	);
	const t = useTranslations("mobile.budget.preview");
	return (
		<ChangeList
			afterChanges={
				keepsClosedMonths(preview) ? (
					<Text tone="fg3" variant="meta">
						{t("closedMonths")}
					</Text>
				) : null
			}
			changes={rows}
			status={status}
			stays={stays}
			unavailable={unavailable}
		/>
	);
}

/**
 * The same dry run in one line, the way the composer's preview line says it:
 * the first row that moves ("Left of Groceries $80 to $100") and how many more
 * move. Before the answer, before there is a body to check and when nothing
 * moves it says nothing. A `notice` (the cap the device refused the amount
 * for) takes its place.
 */
export function BudgetPreviewLine({
	status,
	preview,
	data,
	notice = null,
}: {
	status: PreviewStatus;
	preview: BudgetPreview | null;
	data: BudgetMonth | null;
	notice?: string | null;
}) {
	const t = useTranslations("mobile.composer.changes");
	const tc = useTranslations("mobile.changes");
	const say = useFailureText();
	const { rows } = useChangeRows(preview, data);
	if (status === "idle" || status === "loading") return null;
	let text: string;
	let tone: "fg2" | "attention" = "fg2";
	if (notice !== null) {
		tone = "attention";
		text = notice;
	} else if (saidOf(status) || status === "failed" || status === "refused") {
		tone = "attention";
		text = say(saidOf(status), tc(status === "refused" ? "refused" : "error"));
	} else {
		const first = rows[0];
		if (!first) return null;
		text =
			rows.length > 1
				? t("oneLineMore", {
						figure: `${first.label} ${first.value}`,
						count: rows.length - 1,
					})
				: `${first.label} ${first.value}`;
	}
	return (
		<Text
			accessibilityLiveRegion="polite"
			numberOfLines={notice !== null ? undefined : 1}
			style={{ textAlign: "center" }}
			tabular
			tone={tone}
			variant="small"
		>
			{text}
		</Text>
	);
}
