"use client";

import {
	balanceParseOptions,
	isLiability,
} from "@retrospend/domain/accounts/places";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { MoneyInput } from "~/components/money/money-input";
import { useMoneyLocale } from "~/components/money/use-money-locale";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "~/components/ui/select";
import { Sheet } from "~/components/ui/sheet";
import { Switch } from "~/components/ui/switch";
import { useToast } from "~/components/ui/toast";
import { Unsure } from "~/features/entry/moved";
import { generateId } from "~/lib/id";
import { api } from "~/trpc/react";
import type { AssetTypeKey, WealthAccount } from "../types";
import type { AccountDraft } from "../use-account-actions";
import { balanceTextForType, readBalance } from "./balance";
import { type IconDraft, IconField } from "./icon-field";
import { aprInvalid, LiabilityFields, readLiability } from "./liability-fields";
import { MovedAccount } from "./moved-account";
import { RateTypeChips } from "./rate-type-chips";
import { useAccountForm } from "./use-account-form";

const TYPES: AssetTypeKey[] = [
	"CASH",
	"INVESTMENT",
	"CRYPTO",
	"REAL_ESTATE",
	"VEHICLE",
	"LIABILITY_LOAN",
	"LIABILITY_CREDIT_CARD",
	"LIABILITY_MORTGAGE",
];

/** What Save has to do about the icon: nothing, set a logo or color (or clear it), or upload a picture. */
function iconChange(
	before: WealthAccount["icon"],
	draft: IconDraft,
): AccountDraft["icon"] {
	if (draft.file) return { file: draft.file };
	const now = draft.icon;
	if (before?.kind === now?.kind && before?.value === now?.value) return null;
	// A picture already on the account stays when nothing was picked.
	if (now?.kind === "IMAGE") return null;
	return {
		pick: now ? { kind: now.kind, value: now.value } : null,
	};
}

/** USD is the rate table's base: it always has a value. Others need a row. */
const hasRate = (currency: string, rateTypes: Record<string, string[]>) =>
	currency === "USD" || (rateTypes[currency]?.length ?? 0) > 0;

/**
 * Add account / Edit account: name, type, currency and balance, the rate
 * type when the currency has several, liability terms and Liquid. Saves are
 * today's createAsset / updateAsset (no preview yet: GAPS, 2D).
 */
export function AccountSheet({
	account,
	home,
	rateTypes,
	onOpenChange,
	onSave,
	onSaved,
}: {
	/** Null adds a new account. */
	account: WealthAccount | null;
	home: string;
	rateTypes: Record<string, string[]>;
	onOpenChange: (open: boolean) => void;
	/** `base`: the account the draft is made on, null for a new one, which is saved as `id`. */
	onSave: (
		draft: AccountDraft,
		base: WealthAccount | null,
		id: string,
	) => Promise<void>;
	/** A save nobody could tell of went through. */
	onSaved: (name: string, isNew: boolean) => void;
}) {
	const t = useTranslations("wealthPage.sheets");
	const tt = useTranslations("wealthPage.types");
	const tf = useTranslations("wealthPage.toast");
	const toast = useToast();
	const locale = useMoneyLocale();
	const [id] = useState(() => account?.id ?? generateId());
	const rows = api.useUtils().wealth.accounts.row;
	const { form, set, row } = useAccountForm({
		account,
		locale,
		home,
		read: () => rows.fetch({ id }, { staleTime: 0 }),
		cancel: () => void rows.cancel({ id }),
		onSaved: ({ name }) => onSaved(name.trim(), account === null),
		onFailed: () => toast.failed(tf("failed")),
	});
	const { base } = row;
	const { name, type, currency, text, liquid, rateType, icon } = form;
	const types = currency === home ? [] : (rateTypes[currency] ?? []);
	const [tried, setTried] = useState(false);
	// A custom rate counts as a rate while the currency stays the same.
	const rated =
		hasRate(currency, rateTypes) ||
		(base?.valuation.customRate != null && currency === base.amount.currency);
	const debt = isLiability(type);

	const submit = async () => {
		if (!row.begin()) return false;
		setTried(true);
		const minor = readBalance(text, locale, currency, type, !base);
		if (!name.trim() || minor == null || !rated) return false;
		if (debt && aprInvalid(form)) return false;
		try {
			await onSave(
				{
					icon: iconChange(base?.icon ?? null, icon),
					name: name.trim(),
					type,
					balance: { minor, currency },
					rateType: types.length > 1 ? (rateType ?? null) : null,
					liquid: !debt && liquid,
					...readLiability(form, debt, currency, locale, !account),
				},
				base,
				id,
			);
		} catch (error) {
			if (await row.failed(error)) return false;
			throw error;
		}
	};

	return (
		<Sheet
			detent="large"
			onOpenChange={onOpenChange}
			onSubmit={submit}
			open
			submitDisabled={!rated || row.unsure === "checking"}
			submitLabel={base ? t("account.save") : t("account.add")}
			title={base ? t("account.editTitle") : t("account.addTitle")}
		>
			<div className="flex flex-col gap-4">
				{row.unsure ? (
					<Unsure state={row.unsure} />
				) : row.moved ? (
					<MovedAccount both={row.moved} saved={row.saved} />
				) : null}
				<div className="flex flex-col gap-1">
					<Label htmlFor="acct-name">{t("account.name")}</Label>
					<Input
						aria-invalid={tried && !name.trim() ? true : undefined}
						autoFocus
						id="acct-name"
						onChange={(e) => set({ name: e.target.value })}
						placeholder={t("account.namePlaceholder")}
						value={name}
					/>
					{tried && !name.trim() ? (
						<span className="text-danger text-meta" role="alert">
							{t("account.nameMissing")}
						</span>
					) : null}
				</div>
				<div className="flex flex-col gap-1">
					<Label htmlFor="acct-type">{t("account.type")}</Label>
					<Select
						onValueChange={(v) => {
							const next = v as AssetTypeKey;
							set({ type: next, text: balanceTextForType(text, next) });
						}}
						value={type}
					>
						<SelectTrigger className="w-full" id="acct-type">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{TYPES.map((k) => (
								<SelectItem key={k} value={k}>
									{tt(k)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
				<div className="flex flex-col gap-1">
					<Label htmlFor="acct-balance">
						{debt ? t("account.owed") : t("account.balance")}
					</Label>
					<MoneyInput
						currency={currency}
						id="acct-balance"
						onChange={(next) => set({ text: next })}
						onCurrencyChange={(code) => {
							const isSaved = code === base?.amount.currency;
							set({
								currency: code,
								rateType: isSaved ? (base?.rateType ?? null) : null,
							});
						}}
						parseOptions={balanceParseOptions(type)}
						required={!!base}
						showErrors={tried}
						value={text}
					/>
					{rated ? null : (
						<span className="text-attention-text text-small">
							{t("account.noRate", { currency })}
						</span>
					)}
				</div>
				<RateTypeChips
					onChange={(next) => set({ rateType: next })}
					types={types}
					value={rateType}
				/>
				<IconField
					name={name}
					onChange={(next) => set({ icon: next })}
					value={icon}
				/>
				{debt ? (
					<LiabilityFields
						currency={currency}
						isNew={!account}
						onChange={set}
						showErrors={tried}
						state={form}
					/>
				) : (
					<div className="min-h-ctl flex items-center justify-between gap-3">
						<Label htmlFor="acct-liquid">{t("account.liquid")}</Label>
						<Switch
							checked={liquid}
							id="acct-liquid"
							onCheckedChange={(next) => set({ liquid: next })}
						/>
					</div>
				)}
			</div>
		</Sheet>
	);
}
