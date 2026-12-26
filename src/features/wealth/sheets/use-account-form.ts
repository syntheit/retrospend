"use client";

import {
	currencyMoved,
	type EditFields,
	isStored,
	rebaseEdit,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import { useEffect, useRef, useState } from "react";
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
	icon: IconDraft;
}
export type AccountField =
	| "name"
	| "type"
	| "balance"
	| "liquid"
	| "rateType"
	| "apr"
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
	rateType: { names: ["rateType"], saved: (f) => f.rateType },
	apr: { names: ["apr"], saved: (f) => f.apr.trim() },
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
		icon: { icon: account?.icon ?? null, file: null },
	};
}

/** `opened`: the account as the sheet read it. `mine`: what the person made of it. `now`: as it is saved now. */
export function rebaseAccountForm(
	input: Record<"opened" | "mine" | "now", AccountForm> & { locale: string },
) {
	const { locale, ...forms } = input;
	return rebaseEdit({
		...forms,
		fields: fieldsIn(locale),
		together: currencyMoved(forms) ? [["balance", "rateType"]] : [],
	});
}

/**
 * The state of Add and Edit account. When the account changes elsewhere while
 * it is edited, the newer one goes under the form: only what the person
 * changed stays, and `moved` names what Save would then replace.
 */
export function useAccountForm({
	account,
	locale,
	home,
	onStored,
}: {
	account: WealthAccount | null;
	locale: string;
	home: string;
	/** A save nobody answered went through, over `before`. `isAll`: nothing was typed since. */
	onStored: (now: WealthAccount, before: WealthAccount, isAll: boolean) => void;
}) {
	const [made, setMade] = useState(() => ({
		account,
		form: startOf(account, { locale, home }),
	}));
	const [form, setForm] = useState(made.form);
	const [moved, setMoved] = useState<readonly AccountField[] | null>(null);
	/** What is on its way, and what was sent and answered by nobody. */
	const isSending = useRef(false);
	const lost = useRef<AccountForm | null>(null);
	const [settled, setSettled] = useState(0);
	const fields = fieldsIn(locale);

	// biome-ignore lint/correctness/useExhaustiveDependencies: only a newer account, or the end of a save, does anything here
	useEffect(() => {
		// While a save is on its way, what comes in may be that save.
		if (!account || !made.account || isSending.current) return;
		if (account === made.account) return;
		const now = startOf(account, { locale, home });
		const before = made.form;
		const forms = { opened: before, mine: form, now };
		setMade({ account, form: now });
		const sent = lost.current;
		lost.current = null;
		if (sent && isStored({ ...forms, fields, sent, mayFill: ["rateType"] })) {
			// It went through. What was typed since is still to be saved.
			const { draft, kept } = rebaseAccountForm({
				...forms,
				opened: sent,
				locale,
			});
			setForm(draft);
			return onStored(account, made.account, kept.length === 0);
		}
		// A newer rate or home value is no change of the account.
		const { stored } = made.account;
		const isEdited =
			account.stored?.version !== stored?.version ||
			account.stored?.balance !== stored?.balance ||
			!isStored({ fields, opened: before, sent: before, now });
		if (!isEdited) return;
		const next = rebaseAccountForm({ ...forms, locale });
		setForm(next.draft);
		setMoved((m) => [...new Set([...(m ?? []), ...next.both])]);
	}, [account, settled]);

	return {
		form,
		set: (patch: Partial<AccountForm>) => setForm((f) => ({ ...f, ...patch })),
		/** The account the form is made on. */
		base: made.account,
		saved: made.form,
		/** Null until it changed elsewhere; a field put back to the saved value is not among them. */
		moved:
			moved?.filter((f) => savesDifferently(fields[f], form, made.form)) ??
			null,
		sending: () => {
			isSending.current = true;
		},
		/** `isLost`: nobody answered, so it may have gone through. */
		failed: (isLost: boolean) => {
			isSending.current = false;
			if (isLost) lost.current ??= form;
			setSettled((n) => n + 1);
		},
	};
}
