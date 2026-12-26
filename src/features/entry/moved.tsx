"use client";

import type { Unsure as UnsureState } from "@retrospend/domain/save-outcome";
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
	isSplitDropped = false,
}: {
	row: "expense" | "account" | "recurring";
	what: readonly string[];
	/** The person's split could not be kept. */
	isSplitDropped?: boolean;
}) {
	const t = useTranslations("moved");
	const format = useFormatter();
	return (
		<Notice tone="attention">
			{isSplitDropped ? <span className="block">{t("split")}</span> : null}
			{what.length > 0 ? (
				<span className="block">
					{t("replaces", {
						what: format.list([...what], { type: "conjunction" }),
					})}
				</span>
			) : isSplitDropped ? null : (
				t(row)
			)}
		</Notice>
	);
}

/** Nobody can tell whether the save went through: nothing else is sent until its row was read. */
export function Unsure({ state }: { state: NonNullable<UnsureState> }) {
	const t = useTranslations("moved");
	return (
		<Notice tone="attention">
			{t(state === "waiting" ? "unsureWaiting" : "unsure")}
		</Notice>
	);
}
