"use client";

import { isLiability } from "@retrospend/domain/accounts/places";
import {
	type EditFields,
	isOtherCurrency,
	type Merge,
} from "@retrospend/domain/edit-rebase";
import { draftFromMinor } from "@retrospend/domain/parse";
import { useState } from "react";
import { useSavedRow } from "~/lib/use-saved-row";
import type { AssetTypeKey, WealthAccount } from "../types";
import { balanceStartText, readBalance } from "./balance";
import type { IconDraft } from "./icon-field";
import { aprInvalid, readLiability } from "./liability-fields";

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

/** What each field stores. The version of an account moves for neither its name nor its balance. */
function fieldsIn(
	locale: string,
	isNew: boolean,
): EditFields<AccountForm, AccountField> {
	const terms = (f: AccountForm) =>
		readLiability(f, isLiability(f.type), f.currency, locale, isNew);
	return {
		name: { names: ["name"], saved: (f) => f.name.trim() },
		type: { names: ["type"], saved: (f) => f.type },
		balance: {
			names: ["text", "currency"],
			saved: (f) => [
				readBalance(f.text, locale, f.currency, f.type, isNew) ?? f.text,
				f.currency,
			],
		},
		liquid: {
			names: ["liquid"],
			saved: (f) => !isLiability(f.type) && f.liquid,
		},
		rateType: {
			names: ["rateType"],
			saved: (f) => f.rateType,
			isOpen: (f) => f.rateType === null,
		},
		apr: {
			names: ["apr"],
			saved: (f) =>
				isLiability(f.type) && aprInvalid(f) ? f.apr : terms(f).apr,
		},
		// An edit does not send these: `terms` has none.
		minimum: { names: ["minimum"], saved: (f) => terms(f).minimumPayment },
		due: { names: ["due"], saved: (f) => terms(f).dueDay },
		icon: {
			names: ["icon"],
			saved: ({ icon: { icon, file } }) =>
				file ? "a new picture" : icon && [icon.kind, icon.value],
		},
	};
}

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

export const accountMerge = (
	locale: string,
	isNew: boolean,
): Merge<AccountForm, AccountField> => ({
	fields: fieldsIn(locale, isNew),
	// Each of these is in the account's currency.
	together: (forms) =>
		isOtherCurrency(forms) ? [["balance", "rateType", "minimum"]] : [],
});

/** The state of Add and Edit account, over the account it was opened with (lib/use-saved-row.ts). */
export function useAccountForm({
	account,
	locale,
	home,
	read,
	cancel,
	onSaved,
	onFailed,
}: {
	/** Null for a new one. */
	account: WealthAccount | null;
	locale: string;
	home: string;
	read: () => Promise<WealthAccount | null>;
	cancel: () => void;
	onSaved: (form: AccountForm) => void;
	onFailed: () => void;
}) {
	const [form, setForm] = useState(() => startOf(account, { locale, home }));
	const row = useSavedRow({
		opened: account,
		draftOf: (a) => startOf(a, { locale, home }),
		draft: form,
		setDraft: setForm,
		merge: accountMerge(locale, account === null),
		// The version moves for a setting, not for the balance.
		stampOf: (a) => `${a.stored?.version}:${a.stored?.balance}`,
		read,
		cancel,
		onSaved: () => onSaved(form),
		onFailed,
	});
	return {
		form,
		set: (patch: Partial<AccountForm>) => setForm((f) => ({ ...f, ...patch })),
		row,
	};
}
