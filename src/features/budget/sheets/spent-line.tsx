"use client";

import { useTranslations } from "next-intl";
import { Money } from "~/components/money/money";

type Amount = { minor: number; currency: string };

/** What an envelope spent this month, against its limit when it has one. */
export function SpentLine({
	name,
	spent,
	limit,
}: {
	name: string;
	spent: Amount;
	limit: Amount | null;
}) {
	const t = useTranslations("budgetSheets.limit");
	const values = {
		name,
		spent: () => <Money sign="never" value={spent} />,
	};
	return (
		<p className="text-fg-2 text-small">
			{limit
				? t.rich("spent", { ...values, limit: () => <Money value={limit} /> })
				: t.rich("spentNoLimit", values)}
		</p>
	);
}
