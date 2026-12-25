import { useTranslations } from "use-intl";
import { Note } from "@/features/write/parts";
import { useList } from "@/lib/list";
import { useRateTypeLabel } from "@/ui/Money";
import type { AccountForm } from "./accountBody";

// An account that changed elsewhere while its sheet was open: the newer one is
// taken in under the form, as the composer does with an expense
// (features/entry/rebaseDraft.ts).

/** What a person changes on Edit account. The balance and the currency are only shown there, and follow the account. */
const FIELDS = [
	"name",
	"type",
	"rateType",
	"liquid",
	"apr",
	"minimumMinor",
	"dueDay",
] as const satisfies readonly (keyof AccountForm)[];
export type AccountField = (typeof FIELDS)[number];

const savedAs = (form: AccountForm, field: AccountField) => {
	const value = form[field];
	return typeof value === "string" ? value.trim() : value;
};
export const accountDiffers = (
	field: AccountField,
	a: AccountForm,
	b: AccountForm,
) =>
	savedAs(a, field) !== savedAs(b, field) ||
	(field === "minimumMinor" && a.minimumInvalid === true);

/** `opened`: the account as the sheet read it. `mine`: what the person made of it. `now`: as it is saved now. */
export function rebaseAccount(
	opened: AccountForm,
	mine: AccountForm,
	now: AccountForm,
): { form: AccountForm; kept: AccountField[]; both: AccountField[] } {
	const kept = FIELDS.filter((f) => accountDiffers(f, mine, opened));
	const form = { ...now };
	for (const field of kept) Object.assign(form, { [field]: mine[field] });
	const both = kept.filter(
		(f) => accountDiffers(f, opened, now) && accountDiffers(f, mine, now),
	);
	return { form, kept, both };
}

/** What Save would replace of the change made elsewhere, or that the rest of the form is the newer account's. */
export function MovedAccountNote({
	both,
	saved,
}: {
	both: readonly AccountField[];
	saved: AccountForm;
}) {
	const t = useTranslations("mobile.wealth.account");
	const tw = useTranslations("mobile.wealth");
	const tm = useTranslations("mobile.moved");
	const rateName = useRateTypeLabel();
	const list = useList();
	const words: Record<AccountField, () => string> = {
		name: () => saved.name,
		type: () => tw(`types.${saved.type}` as "types.CASH"),
		rateType: () => (saved.rateType ? rateName(saved.rateType) : t("rateType")),
		liquid: () => t("liquid"),
		apr: () => t("apr"),
		minimumMinor: () => t("minimum"),
		dueDay: () => t("dueDay"),
	};
	return (
		<Note tone="attention">
			{both.length > 0
				? tm("replaces", { what: list(both.map((f) => words[f]())) })
				: tm("account")}
		</Note>
	);
}
