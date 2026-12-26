"use client";

import { balanceParseOptions } from "@retrospend/domain/accounts/places";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Money } from "~/components/money/money";
import { MoneyInput } from "~/components/money/money-input";
import { useMoneyLocale } from "~/components/money/use-money-locale";
import { useRateFormat } from "~/components/money/use-rate-format";
import { useRowDates } from "~/components/rows/dates";
import { Sheet } from "~/components/ui/sheet";
import { useToast } from "~/components/ui/toast";
import { Unsure } from "~/features/entry/moved";
import { isStale } from "~/lib/stale";
import { api } from "~/trpc/react";
import type { WealthAccount } from "../types";
import { readBalance } from "./balance";
import { MovedAccount } from "./moved-account";
import { RateTypeChips, useRateLabel } from "./rate-type-chips";
import { useAccountForm } from "./use-account-form";

/**
 * Update balance: the new balance in the account's currency and, when the
 * currency has several rate types, the type it is valued at from today
 * (earlier days keep theirs: each snapshot stores its own type). No
 * "What this changes" block yet: the mutation has no preview (GAPS, 2D).
 * After a save nobody can tell of, the account is read before anything else is
 * sent (lib/use-saved-row.ts).
 */
export function UpdateBalanceSheet({
	account: opened,
	onOpenChange,
	onSave,
	onSaved,
}: {
	account: WealthAccount;
	onOpenChange: (open: boolean) => void;
	onSave: (
		value: { minor: number; currency: string },
		rateType: string | null,
		/** The account the count is made on. */
		base: WealthAccount,
	) => Promise<void>;
	/** A save nobody could tell of went through. */
	onSaved: () => void;
}) {
	const t = useTranslations("wealthPage.sheets");
	const locale = useMoneyLocale();
	const { short } = useRowDates();
	const rateLabel = useRateLabel();
	const fmt = useRateFormat();
	const tf = useTranslations("wealthPage.toast");
	const toast = useToast();
	const { id } = opened;
	const rows = api.useUtils().wealth.accounts.row;
	const read = () => rows.fetch({ id }, { staleTime: 0 });
	const { form, set, row } = useAccountForm({
		account: opened,
		locale,
		home: opened.home?.currency ?? opened.amount.currency,
		read,
		cancel: () => void rows.cancel({ id }),
		onSaved,
		onFailed: () => toast.failed(tf("failed")),
	});
	const account = row.base ?? opened;
	const currency = account.amount.currency;
	const { text, rateType: type } = form;
	const [tried, setTried] = useState(false);
	const home = account.home?.currency ?? null;
	// A type's name always carries its number (R8).
	const named = (key: string | null) => {
		if (!key) return "";
		const label = rateLabel(key);
		return (
			(home
				? fmt.typed(label, currency, home, account.typeRates[key])
				: null) ?? label
		);
	};
	const changed =
		type != null && account.rateType != null && type !== account.rateType;
	return (
		<Sheet
			detent="large"
			onOpenChange={onOpenChange}
			onSubmit={async () => {
				if (!row.begin()) return false;
				setTried(true);
				const minor = readBalance(text, locale, currency, account.type);
				if (minor == null) return false;
				const save = (base: WealthAccount) =>
					onSave({ minor, currency }, type, base);
				try {
					await save(account).catch(async (error) => {
						// A count stands whatever moved before it, unless what moved may be
						// an earlier save of this very sheet.
						const now = row.reads === 0 && isStale(error) && (await read());
						if (!now) throw error;
						await save(now);
					});
				} catch (error) {
					if (await row.failed(error)) return false;
					throw error;
				}
			}}
			open
			submitDisabled={row.unsure === "checking"}
			submitLabel={t("update.submit")}
			title={t("update.title")}
		>
			<div className="flex flex-col gap-4">
				{row.unsure ? (
					<Unsure state={row.unsure} />
				) : row.moved ? (
					<MovedAccount both={row.moved} saved={row.saved} />
				) : null}
				<div className="flex items-center gap-3">
					<div className="min-w-0">
						<div className="text-body text-fg truncate font-semibold">
							{account.name}
						</div>
						<div className="text-fg-3 text-meta">
							{t.rich("update.now", {
								amount: () => (
									<Money
										sign={account.kind === "liability" ? "never" : undefined}
										value={account.amount}
									/>
								),
								date: short(account.updated),
							})}
						</div>
					</div>
				</div>
				<MoneyInput
					autoFocus
					currency={currency}
					onChange={(next) => set({ text: next })}
					parseOptions={balanceParseOptions(account.type)}
					required
					showErrors={tried}
					value={text}
				/>
				{account.home === null ? (
					<p className="text-attention-text text-small">
						{t("noRate", { currency })}
					</p>
				) : null}
				<RateTypeChips
					onChange={(next) => set({ rateType: next })}
					types={account.rateTypes}
					value={type}
				/>
				{account.rateTypes.length > 1 && type ? (
					<p
						className={
							changed
								? "text-attention-text text-small"
								: "text-fg-2 text-small"
						}
					>
						{changed
							? t("update.rateChange", {
									next: named(type),
									before: named(account.rateType),
								})
							: t("valuedAt", { type: named(type) })}
					</p>
				) : null}
			</div>
		</Sheet>
	);
}
