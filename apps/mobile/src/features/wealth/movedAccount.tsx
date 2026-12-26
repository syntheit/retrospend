import {
	currencyMoved,
	type EditFields,
	rebaseEdit,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import { settleSave } from "@retrospend/domain/save-outcome";
import { useTranslations } from "use-intl";
import { useMoneyText } from "@/features/read/useMoneyText";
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
/** What a person changes. The balance is only typed on a new account; on Edit account it follows the saved one. */
const FIELDS = {
	name: field("name"),
	type: field("type"),
	balance: {
		names: ["minor", "currency"],
		saved: (form) => [form.minor, form.currency],
	},
	rateType: { ...field("rateType"), isOpen: (form) => form.rateType === null },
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

interface Forms {
	/** The account as the sheet read it. */
	opened: AccountForm;
	/** What the person made of it. */
	mine: AccountForm;
	/** As it is saved now. */
	now: AccountForm;
}
const mergeOf = (forms: Forms) => ({
	...forms,
	fields: FIELDS as EditFields<AccountForm, AccountField>,
	// Each of these is in the account's currency.
	together: currencyMoved(forms)
		? ([["balance", "rateType", "minimumMinor"]] as const)
		: [],
});

export const rebaseAccount = (forms: Forms) => rebaseEdit(mergeOf(forms));

/** After a save nobody can tell of. `isSameRow`: `now` has the version the sheet was opened with. */
export const settleAccount = (forms: Forms, isSameRow: boolean) =>
	settleSave({ ...mergeOf(forms), isSameRow }).kind;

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
	const money = useMoneyText();
	const list = useList();
	const words: Record<AccountField, () => string> = {
		name: () => saved.name,
		type: () => tw(`types.${saved.type}` as "types.CASH"),
		balance: () => money({ minor: saved.minor ?? 0, currency: saved.currency }),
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
