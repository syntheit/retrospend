"use client";

import {
	currencyMoved,
	type EditFields,
	rebaseEdit,
} from "@retrospend/domain/edit-rebase";
import { draftFromMinor, parseMoneyInput } from "@retrospend/domain/parse";
import { settleSave } from "@retrospend/domain/save-outcome";
import { useState } from "react";
import { useSavedRow } from "~/lib/use-saved-row";
import type { AssetTypeKey, WealthAccount } from "../types";
import { balanceStartText, readBalance } from "./balance";
import type { IconDraft } from "./icon-field";

/** What the sheet holds of an account while it is edited. */
export interface AccountForm {
	name: string;
	type: AssetTypeKey;
	currency: string;
	/** The balance as typed. */
	text: string;
	liquid: boolean;
	rateType: string | null;
	/** The yearly rate of a debt, as typed. */
	apr: string;
	/** The other terms of a debt, as typed; only a new account asks for them. */
	minimum: string;
	due: string;
	icon: IconDraft;
}
export type AccountField =
	| "name"
	| "type"
	| "balance"
	| "liquid"
	| "rateType"
	| "apr"
	| "minimum"
	| "due"
	| "icon";

const fieldsIn = (locale: string): EditFields<AccountForm, AccountField> => ({
	name: { names: ["name"], saved: (f) => f.name.trim() },
	type: { names: ["type"], saved: (f) => f.type },
	balance: {
		names: ["text", "currency"],
		saved: (f) => [
			readBalance(f.text, locale, f.currency, f.type) ?? f.text,
			f.currency,
		],
	},
	liquid: { names: ["liquid"], saved: (f) => f.liquid },
	rateType: {
		names: ["rateType"],
		saved: (f) => f.rateType,
		isOpen: (f) => f.rateType === null,
	},
	apr: { names: ["apr"], saved: (f) => f.apr.trim() },
	minimum: {
		names: ["minimum"],
		saved: (f) => {
			const read = parseMoneyInput(f.minimum, locale, f.currency);
			return read.ok ? read.minor : f.minimum.trim();
		},
	},
	due: { names: ["due"], saved: (f) => f.due.trim() },
	icon: {
		names: ["icon"],
		saved: ({ icon: { icon, file } }) =>
			file ? "a new picture" : icon && [icon.kind, icon.value],
	},
});

export function startOf(
	account: WealthAccount | null,
	{ locale, home }: { locale: string; home: string },
): AccountForm {
	return {
		name: account?.name ?? "",
		type: account?.type ?? "CASH",
		currency: account?.amount.currency ?? home,
		text: balanceStartText(account, locale),
		liquid: account ? account.liquid : true,
		rateType: account?.rateType ?? null,
		apr: account?.apr != null ? String(account.apr) : "",
		minimum: account?.terms.minimum
			? draftFromMinor(
					account.terms.minimum.minor,
					locale,
					account.terms.minimum.currency,
				)
			: "",
		due: String(account?.terms.dueDay ?? ""),
		icon: { icon: account?.icon ?? null, file: null },
	};
}

type Forms = Record<"opened" | "mine" | "now", AccountForm>;
const mergeOf = (forms: Forms, locale: string) => ({
	...forms,
	fields: fieldsIn(locale),
	// Each of these is in the account's currency.
	together: currencyMoved(forms)
		? ([["balance", "rateType", "minimum"]] satisfies AccountField[][])
		: [],
});

/** `opened`: the account as the sheet read it. `mine`: what the person made of it. `now`: as it is saved now. */
export const rebaseAccountForm = (forms: Forms, locale: string) =>
	rebaseEdit<AccountForm, AccountField>(mergeOf(forms, locale));

/** After a save nobody can tell of: what the account read since says. */
export const settleAccountForm = (
	forms: Forms,
	isSameRow: boolean,
	locale: string,
) =>
	settleSave<AccountForm, AccountField>({
		...mergeOf(forms, locale),
		isSameRow,
	});

/** The state of Add and Edit account, over the account it was opened with (lib/use-saved-row.ts). */
export function useAccountForm({
	account,
	locale,
	home,
	read,
	onSaved,
}: {
	/** Null for a new one. */
	account: WealthAccount | null;
	locale: string;
	home: string;
	read: () => Promise<WealthAccount | null>;
	onSaved: (form: AccountForm) => void;
}) {
	const [form, setForm] = useState(() => startOf(account, { locale, home }));
	const row = useSavedRow({
		opened: account,
		draftOf: (a) => startOf(a, { locale, home }),
		draft: form,
		setDraft: setForm,
		fields: fieldsIn(locale),
		rebase: (forms) => rebaseAccountForm(forms, locale),
		settle: (forms, isSameRow) => settleAccountForm(forms, isSameRow, locale),
		// The version moves for a setting, not for the balance.
		stampOf: (a) => `${a.stored?.version}:${a.stored?.balance}`,
		read,
		onSaved: () => onSaved(form),
	});
	return {
		form,
		set: (patch: Partial<AccountForm>) => setForm((f) => ({ ...f, ...patch })),
		row,
	};
}
