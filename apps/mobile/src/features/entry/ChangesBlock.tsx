import { useFormatter, useTranslations } from "use-intl";
import { monthDate } from "@/features/budget/months";
import { useFigureLabel } from "@/features/write/useFigureLabel";
import { useIsUnknown } from "@/features/write/useIsUnknown";
import { saidOf, useFailureText } from "@/lib/failure";
import {
	type ChangeGroup,
	ChangeList,
	type ChangeRow,
	type ChangeStatus,
} from "@/ui/ChangeList";
import { useChangeWords } from "./changeWords";
import {
	type PlaceLine,
	type PreviewState,
	type ShareLine,
	shownOf,
} from "./preview";

/**
 * What this changes (R30), fed from the composer's dry run: each place that
 * moves, before Save, then what stays. The numbers are the server's dry run of
 * the same write, formatted here and never computed. A total the server
 * converted at reference rates reads with the approximate mark. A
 * split-expense edit also says whose share moves, from the same dry run.
 * Offline there is no dry run, and the block says the write waits on the
 * phone. The layout is the shared ChangeList; this only words the composer's
 * shape for it.
 */
export function ChangesBlock({
	state,
	idle,
	onRetry,
	first = [],
	holds,
}: {
	state: PreviewState;
	/** What to say before there is anything to preview. */
	idle: string;
	/** Asks the server again after an offline or refused dry run. */
	onRetry?: () => void;
	/** What else changes, before the figures. */
	first?: ChangeRow[];
	/** What else was checked and stays. */
	holds?: ChangeRow[];
}) {
	const t = useTranslations("mobile.composer.changes");
	const say = useFailureText();
	const tp = useTranslations("mobile.budget.preview");
	const { money, marked } = useChangeWords();
	const format = useFormatter();
	const diff = state.status === "ready" ? state.diff : null;
	const label = useFigureLabel({ said: diff });
	const isUnknown = useIsUnknown(diff?.unavailable);
	const shown = diff ? shownOf(diff) : null;
	const shares = shown?.shares;
	const shareText = (s: ShareLine) =>
		s.before && s.after
			? t("shares.change", { before: money(s.before), after: money(s.after) })
			: s.after
				? t("shares.joins", { after: money(s.after) })
				: t("shares.leaves", { before: s.before ? money(s.before) : "" });

	const place = (name: string, { key, before, after }: PlaceLine) => ({
		key,
		label: name,
		value: tp("beforeAfter", { before: money(before), after: money(after) }),
	});
	const changes: ChangeRow[] = [
		...first,
		...(shown?.places.accounts ?? []).map((a) => place(a.name, a)),
		...(shown?.places.envelopes ?? []).map((e) =>
			place(
				e.month
					? tp("leftOfIn", {
							name: e.name,
							month: format.dateTime(monthDate(e.month), {
								month: "long",
								timeZone: "UTC",
							}),
						})
					: tp("leftOf", { name: e.name }),
				e,
			),
		),
		...(shown?.moved ?? []).map((line) => ({
			key: line.key,
			label: label(line.figure).name,
			value: marked(money(line.delta, "exceptZero"), line.approx),
			detail: line.after
				? t("to", { amount: marked(money(line.after), line.approx) })
				: undefined,
		})),
	];
	const groups: ChangeGroup[] = [];
	if (shares && shares.length > 0) {
		groups.push({
			key: "shares",
			title: t("shares.title"),
			rows: shares.map((s) => ({
				key: s.key,
				label: s.you ? t("shares.you") : s.name,
				value: shareText(s),
			})),
			note: t("shares.told"),
		});
	} else if (shares) {
		groups.push({ key: "shares", rows: [], note: t("shares.same") });
	}

	let status: ChangeStatus = "ready";
	let message: string | undefined;
	switch (state.status) {
		case "idle":
			status = "idle";
			message = idle || undefined;
			break;
		case "loading":
			status = "loading";
			break;
		case "offline":
			message = t("offline");
			break;
		case "refused":
			status = "refused";
			message =
				state.reason === "missingRate"
					? t("noRate", { currency: state.currency })
					: state.reason === "split"
						? t("splitOff")
						: say(saidOf(state.reason), t("refused"));
			break;
		case "ready":
			break;
	}
	const retry =
		state.status === "offline" || state.status === "refused"
			? onRetry
			: undefined;
	return (
		<ChangeList
			changes={changes}
			groups={groups}
			holds={holds}
			message={message}
			onRetry={retry}
			status={status}
			stays={(shown?.stays ?? []).map((id) => label(id).inline)}
			unavailable={(shown?.unknown ?? [])
				.filter(isUnknown)
				.map((id) => label(id).inline)}
		/>
	);
}
