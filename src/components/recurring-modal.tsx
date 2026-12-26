"use client";

import { useTranslations } from "next-intl";
import { Sheet } from "~/components/ui/sheet";
import { SkeletonRows } from "~/components/ui/skeleton";
import { api } from "~/trpc/react";
import { RecurringSheet } from "./recurring-sheet";

interface RecurringModalProps {
	templateId?: string | null;
	open: boolean;
	onClose: () => void;
}

/** Add or edit a recurring expense. A saved one is read again first: the form never starts from a copy that is already being replaced. */
export function RecurringModal({
	templateId,
	open,
	onClose,
}: RecurringModalProps) {
	const t = useTranslations("recurring");
	const { data: settings } = api.settings.getGeneral.useQuery();
	const template = api.recurring.get.useQuery(
		{ id: templateId ?? "" },
		{ enabled: !!templateId, refetchOnMount: "always" },
	);
	const isReading =
		!!templateId &&
		(!template.data || (template.isFetching && !template.isFetchedAfterMount));
	if (!settings || isReading)
		return (
			<Sheet
				onOpenChange={(next) => !next && onClose()}
				open={open}
				title={templateId ? t("editSubscription") : t("newSubscription")}
			>
				<SkeletonRows count={5} />
			</Sheet>
		);
	return (
		<RecurringSheet
			currency={settings.defaultCurrency ?? "USD"}
			homeCurrency={settings.homeCurrency ?? "USD"}
			onClose={onClose}
			open={open}
			template={template.data ?? null}
		/>
	);
}
