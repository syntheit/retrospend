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

	/** What an edit sends. The name and the balance only when they changed: what moved meanwhile is not ours to send back. */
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
	/** The Undo puts back what the edit changed, only while the account is as the edit left it. */
	const editSaved = (
		a: WealthAccount,
		name: string,
		sent: { name?: string; balance?: number },
		version: number | undefined,
	) =>
		toast.saved(t("saved", { name }), {
			undo: () =>
				edit.mutateAsync({
					id: a.id,
					expectedVersion: version,
					...(sent.name !== undefined && { name: a.name }),
					...(sent.balance !== undefined && {
						balance: Number(a.stored?.balance),
						expectedBalance: String(sent.balance),
					}),
					type: a.type,
					currency: a.amount.currency,
					...rateInput(a, a.amount.currency, null),
					isLiquid: a.liquid,
					interestRate: a.apr ?? undefined,
				}),
		});

	return {
		handlers,
		/** The account as the page has it now. */
		current: (a: WealthAccount) => byId.get(a.id) ?? a,
		refresh,
		/** A save nobody answered went through: `now` is what it left. */
		savedUnheard(now: WealthAccount, before: WealthAccount) {
			editSaved(
				before,
				now.name,
				{
					name: now.name === before.name ? undefined : now.name,
					balance:
						now.stored?.balance === before.stored?.balance
							? undefined
							: Number(now.stored?.balance),
				},
				now.stored?.version,
			);
		},
		async updateBalance(
			a: WealthAccount,
			value: MoneyValue,
			rateType: string | null,
		) {
			const changed =
				rateType && rateType !== a.rateType ? rateType : undefined;
			const next = major(storedBalance(a, a.type, value));
			await update.mutateAsync({
				assetId: a.id,
				newBalance: next,
				exchangeRateType: changed,
			});
			toast.saved(t("updated", { name: a.name }), {
				undo: () =>
					update.mutateAsync({
						assetId: a.id,
						newBalance: Number(a.stored?.balance),
						expectedBalance: String(next),
						// Back to the stored valuation (a custom rate with its rate).
						...(changed ? rateInput(a, a.amount.currency, null) : {}),
					}),
			});
		},
		async closeAccount(a: WealthAccount) {
			await close.mutateAsync({ id: a.id });
			toast.saved(t("closed", { name: a.name }), {
				undo: () => reopen.mutateAsync({ id: a.id }),
			});
		},
		async saveAccount(a: WealthAccount | null, d: AccountDraft) {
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
			const left = await edit.mutateAsync({
				id: a.id,
				expectedVersion: a.stored?.version,
				...sent,
			});
			await applyIcon(a.id);
			editSaved(a, d.name, sent, left.version);
		},
	};
}
