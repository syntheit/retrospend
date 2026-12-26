"use client";

import { useFormatter, useTranslations } from "next-intl";
import { Notice } from "~/components/ui/notice";

/**
 * A row changed elsewhere while it was edited, also by someone it is shared
 * with. `what`: each thing Save would replace of that change, by its value;
 * none, and the line says that the rest of the form is the newer row's.
 */
export function Moved({
	row,
	what,
}: {
	row: "expense" | "account" | "recurring";
	what: readonly string[];
}) {
	const t = useTranslations("moved");
	const format = useFormatter();
	return (
		<Notice tone="attention">
			{what.length === 0
				? t(row)
				: t("replaces", {
						what: format.list([...what], { type: "conjunction" }),
					})}
		</Notice>
	);
}
