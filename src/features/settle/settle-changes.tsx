"use client";

import { useTranslations } from "next-intl";
import { Balance } from "~/components/money/balance";
import { Money } from "~/components/money/money";
import { ChangeValue, SheetChanges } from "~/components/ui/sheet-changes";
import { useFigureLabel } from "~/features/budget/sheets/figure-changes";
import { usePoolNameIn } from "~/features/budget/sheets/pool";
import { isNoBudget } from "~/features/entry/changes";
import type { PersonIdentityDTO } from "~/features/people/types";
import type { SettleState } from "./use-settle";

type Preview = NonNullable<SettleState["preview"]>;
type Change = Preview["changes"][number];

const zero = (currency: string) => ({ minor: 0, currency });

/** What this changes, and what was checked and does not change (R30). */
export function Changes({
	preview,
	person,
	done,
}: {
	preview: Pick<Preview, "changes" | "unchanged" | "unavailable">;
	person: PersonIdentityDTO;
	done?: boolean;
}) {
	const t = useTranslations("settleSheet.changes");
	/** What a payment moves in the budget, and the figures every write checks. */
	const other = useFigureLabel(usePoolNameIn(preview));
	// Inside a sentence: "Nothing else changes: what people owe you stays as it is."
	const inline = (id: string) =>
		id === "owed.owedToYou"
			? t("owedToYouInline")
			: id === "owed.youOwe"
				? t("youOweInline")
				: id === "balance.person"
					? t("yourBalance", { name: person.name })
					: other(id).inline;
	const label = (c: Change) =>
		c.id === "balance.person"
			? t("balance", { name: person.name, currency: c.currency })
			: c.id === "owed.owedToYou"
				? t("owedToYou")
				: c.id === "owed.youOwe"
					? t("youOwe")
					: other(c.id).name;
	const show = (c: Change, m: { minor: number; currency: string }) =>
		c.id === "balance.person" ? <Balance amount={m} /> : <Money value={m} />;
	return (
		<SheetChanges
			done={done}
			lines={preview.changes.map((c) => ({
				key: `${c.id}-${c.currency}`,
				label: label(c),
				value: (
					<ChangeValue
						from={show(c, c.before ?? zero(c.currency))}
						to={show(c, c.after ?? zero(c.currency))}
					/>
				),
			}))}
			stays={preview.unchanged.map((u) => inline(u.id))}
			unavailable={preview.unavailable
				.filter((u) => !isNoBudget(u))
				.map((u) => inline(u.id))}
		/>
	);
}
