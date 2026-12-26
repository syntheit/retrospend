import {
	type EditFields,
	rebaseEdit,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import { useTranslations } from "use-intl";
import { Note } from "@/features/write/parts";
import { useList } from "@/lib/list";
import { useRateTypeLabel } from "@/ui/Money";
import type { AccountForm } from "./accountBody";

// An account that changed elsewhere while its sheet was open: the newer one is
// taken in under the form, as the composer does with an expense
// (features/entry/rebaseDraft.ts), by the domain's merge.

const field = (name: keyof AccountForm) => ({
	names: [name],
	saved: (form: AccountForm) => {
		const value = form[name];
		return typeof value === "string" ? value.trim() : value;
	},
});
/** What a person changes on Edit account. The balance and the currency are only shown there, and follow the account. */
const FIELDS = {
	name: field("name"),
	type: field("type"),
	rateType: field("rateType"),
	liquid: field("liquid"),
	apr: field("apr"),
	minimumMinor: {
		names: ["minimumMinor"],
		saved: (form) => [form.minimumMinor, form.minimumInvalid === true],
	},
	dueDay: field("dueDay"),
} satisfies EditFields<AccountForm, string>;
export type AccountField = keyof typeof FIELDS;

export const accountDiffers = (
	name: AccountField,
	a: AccountForm,
	b: AccountForm,
) => savesDifferently(FIELDS[name], a, b);

/** `opened`: the account as the sheet read it. `mine`: what the person made of it. `now`: as it is saved now. */
export const rebaseAccount = (
	opened: AccountForm,
	mine: AccountForm,
	now: AccountForm,
) =>
	rebaseEdit<AccountForm, AccountField>({ fields: FIELDS, opened, mine, now });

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
	const tm = useTranslations("moved");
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
