import {
	currencyMoved,
	type EditFields,
	type Merge,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import { useTranslations } from "use-intl";
import { useMoneyText } from "@/features/read/useMoneyText";
import { Note } from "@/features/write/parts";
import { useList } from "@/lib/list";
import { useRateTypeLabel } from "@/ui/Money";
import { type AccountForm, fields } from "./accountBody";

// An account that changed elsewhere while its sheet was open: the newer one is
// taken in under the form, as the composer does with an expense
// (features/entry/rebaseDraft.ts), by the domain's merge.

/** One field as it is stored: a debt has no Liquid, an asset no terms. */
const field = (
	name: keyof AccountForm,
	stored: keyof ReturnType<typeof fields>,
) => ({
	names: [name],
	saved: (form: AccountForm) => fields(form, 0)[stored] ?? null,
});
const FIELDS = {
	name: field("name", "name"),
	type: field("type", "type"),
	balance: {
		names: ["minor", "currency"],
		saved: (form) => [form.minor, form.currency],
	},
	rateType: {
		...field("rateType", "rateType"),
		isOpen: (form) => form.rateType === null,
	},
	liquid: field("liquid", "isLiquid"),
	apr: {
		names: ["apr"],
		saved: (form) => {
			const { interestRate } = fields(form, 0);
			return interestRate && Number(interestRate);
		},
	},
	minimumMinor: {
		names: ["minimumMinor"],
		saved: (form) => [
			fields(form, 0).minimumPayment,
			form.minimumInvalid === true,
		],
	},
	dueDay: field("dueDay", "dueDay"),
} satisfies EditFields<AccountForm, string>;
export type AccountField = keyof typeof FIELDS;

export const accountDiffers = (
	name: AccountField,
	a: AccountForm,
	b: AccountForm,
) => savesDifferently(FIELDS[name], a, b);

/** `isAdd`: the sheet was opened for a new account. Only then is the balance typed there; an edit shows it, and it follows the account. */
export const accountMerge = (
	isAdd: boolean,
): Merge<AccountForm, AccountField> => ({
	fields: isAdd
		? FIELDS
		: { ...FIELDS, balance: { ...FIELDS.balance, entered: () => null } },
	// Each of these is in the account's currency.
	together: (forms) =>
		currencyMoved(forms) ? [["balance", "rateType", "minimumMinor"]] : [],
});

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
