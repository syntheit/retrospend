"use client";

import { fromMinor } from "@retrospend/domain/money-minor";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import type { AccountTarget } from "~/components/actions/registry";
import type { ActionHandlers } from "~/components/actions/types";
import type { MoneyValue } from "~/components/money/format";
import { useToast } from "~/components/ui/toast";
import type { PickedIcon } from "~/lib/account-icons";
import { api } from "~/trpc/react";
import { rateInput } from "./rate-input";
import { storedBalance } from "./sheets/balance";
import type { AssetTypeKey, WealthAccount, WealthView } from "./types";

export type SheetState =
	| { kind: "update" | "edit" | "close"; account: WealthAccount }
	| { kind: "add" }
	| null;

/** What the account sheet saves; amounts are Money from the MoneyInput. */
export type AccountDraft = {
	name: string;
	type: AssetTypeKey;
	balance: MoneyValue;
	rateType: string | null;
	liquid: boolean;
	apr: number | null;
	minimumPayment: MoneyValue | null;
	dueDay: number | null;
	/** Null: leave the icon alone. */
	icon: { pick: PickedIcon | null } | { file: File } | null;
};

/**
 * The API takes major units as a number: the exact decimal text of the
 * Money, read as a number (a parse, not arithmetic).
 */
const major = (m: MoneyValue) => Number(fromMinor(m));

/**
 * Every account mutation, with its toast and Undo (R15). Today's wealth
 * mutations have no preview yet (GAPS: 2D adds them). After each write the
 * server view is read again (router.refresh), so every figure stays the
 * server's.
 */
export function useAccountActions(
	view: WealthView,
	open: (s: SheetState) => void,
) {
	const t = useTranslations("wealthPage.toast");
	const toast = useToast();
	const router = useRouter();
	const refresh = () => router.refresh();
	const opts = { onSuccess: refresh };
	const update = api.wealth.updateAssetBalance.useMutation(opts);
	const revertBalance =
		api.wealth.accounts.revertBalanceUpdate.save.useMutation(opts);
	const edit = api.wealth.updateAsset.useMutation(opts);
	const create = api.wealth.createAsset.useMutation(opts);
	const close = api.wealth.closeAsset.useMutation(opts);
	const reopen = api.wealth.reopenAsset.useMutation(opts);
	const remove = api.wealth.deleteAssetPermanently.useMutation(opts);
	const setIcon = api.wealth.setAssetIcon.useMutation();

	const byId = useMemo(() => {
		const all = [...view.groups.flatMap((g) => g.accounts), ...view.closed];
		return new Map(all.map((a) => [a.id, a]));
	}, [view]);
	const find = (target: AccountTarget) => byId.get(target.id);

	const handlers: ActionHandlers<AccountTarget> = {
		updateBalance: (x) => {
			const a = find(x);
			if (a) open({ kind: "update", account: a });
		},
		edit: (x) => {
			const a = find(x);
			if (a) open({ kind: "edit", account: a });
		},
		close: (x) => {
			const a = find(x);
			if (a) open({ kind: "close", account: a });
		},
		reopen: (x) =>
			reopen
				.mutateAsync({ id: x.id })
				.then(() =>
					toast.saved(t("reopened", { name: x.name }), {
						undo: () => close.mutateAsync({ id: x.id }),
					}),
				)
				.catch(() => toast.failed(t("failed"))),
		delete: (x) =>
			remove
				.mutateAsync({ id: x.id })
				.then(() => toast.saved(t("deleted", { name: x.name })))
				.catch(() => toast.failed(t("failed"))),
	};

	/**
	 * What an edit sends. The version of an account moves for neither its name
	 * nor its balance, so each goes only when it was changed here: a balance that
	 * moved meanwhile refuses the edit, a name given meanwhile is replaced.
	 */
	const editOf = (a: WealthAccount, d: Omit<AccountDraft, "icon">) => {
		const next = storedBalance(a, d.type, d.balance);
		const was = storedBalance(a, a.type, a.amount);
		const isNewBalance =
			next.minor !== was.minor || next.currency !== was.currency;
		return {
			...(d.name !== a.name && { name: d.name }),
			...(isNewBalance && {
				balance: major(next),
				expectedBalance: a.stored?.balance,
			}),
			type: d.type,
			currency: d.balance.currency,
			...rateInput(a, d.balance.currency, d.rateType),
			isLiquid: d.liquid,
			interestRate: d.apr ?? undefined,
			minimumPayment: d.minimumPayment ? major(d.minimumPayment) : undefined,
			dueDate: d.dueDay ?? undefined,
		};
	};

	return {
		handlers,
		/** A save nobody could tell of went through: its toast, without the Undo only its answer had. */
		sayDone(name: string, isNew: boolean) {
			refresh();
			toast.saved(t(isNew ? "added" : "saved", { name }));
		},
		async updateBalance(
			a: WealthAccount,
			value: MoneyValue,
			rateType: string | null,
		) {
			const changed =
				rateType && rateType !== a.rateType ? rateType : undefined;
			const { change: made, ...done } = await update.mutateAsync({
				assetId: a.id,
				newBalance: major(storedBalance(a, a.type, value)),
				exchangeRateType: changed,
			});
			toast.saved(t("updated", { name: a.name }), {
				// The server's own: it takes back what this update added to the balance
				// it found, whatever the page showed and whatever moved since.
				undo: () =>
					revertBalance.mutateAsync({
						accountId: made.accountId,
						legId: done.legId,
						rateTypeId: done.rateSwitch?.rateTypeId ?? null,
						previousRate: done.previousRate,
					}),
			});
		},
		async closeAccount(a: WealthAccount) {
			await close.mutateAsync({ id: a.id });
			toast.saved(t("closed", { name: a.name }), {
				undo: () => reopen.mutateAsync({ id: a.id }),
			});
		},
		/** `newId`: the id a new account is saved as, so the form can look for it. */
		async saveAccount(a: WealthAccount | null, d: AccountDraft, newId: string) {
			/** The icon is not a money move: it is set after the account is saved. */
			const applyIcon = async (id: string) => {
				if (!d.icon) return;
				try {
					if ("file" in d.icon) {
						const body = new FormData();
						body.append("file", d.icon.file);
						body.append("accountId", id);
						const res = await fetch("/api/upload/account-icon", {
							method: "POST",
							body,
						});
						if (!res.ok) throw new Error(String(res.status));
					} else {
						await setIcon.mutateAsync({ id, icon: d.icon.pick });
					}
					refresh();
				} catch {
					toast.failed(t("iconFailed"));
				}
			};
			if (!a) {
				const made = await create.mutateAsync({
					id: newId,
					name: d.name,
					type: d.type,
					currency: d.balance.currency,
					balance: major(storedBalance(null, d.type, d.balance)),
					...rateInput(null, d.balance.currency, d.rateType),
					isLiquid: d.liquid,
					interestRate: d.apr ?? undefined,
					minimumPayment: d.minimumPayment
						? major(d.minimumPayment)
						: undefined,
					dueDate: d.dueDay ?? undefined,
				});
				await applyIcon(made.id);
				toast.saved(t("added", { name: d.name }), {
					undo: () => remove.mutateAsync({ id: made.id }),
				});
				return;
			}
			const sent = editOf(a, d);
			const { replaced, ...left } = await edit.mutateAsync({
				id: a.id,
				expectedVersion: a.stored?.version,
				...sent,
			});
			await applyIcon(a.id);
			toast.saved(t("saved", { name: d.name }), {
				// Refused once a setting changed, or a balance it puts back moved,
				// since the edit. A name given since stays.
				undo: () =>
					edit.mutateAsync({
						id: a.id,
						expectedVersion: left.version,
						...(sent.name !== undefined && {
							name: replaced.name,
							expectedName: sent.name,
						}),
						...(sent.balance !== undefined && {
							balance: Number(replaced.balance),
							expectedBalance: fromMinor(storedBalance(a, d.type, d.balance)),
						}),
						type: a.type,
						currency: a.amount.currency,
						...rateInput(a, a.amount.currency, null),
						isLiquid: a.liquid,
						interestRate: a.apr ?? undefined,
					}),
			});
		},
	};
}
