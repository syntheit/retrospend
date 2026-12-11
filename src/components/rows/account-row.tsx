"use client";

import {
	Banknote,
	Building2,
	Car,
	ChartNoAxesCombined,
	Coins,
	CreditCard,
	Landmark,
	type LucideIcon,
} from "lucide-react";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { Money } from "~/components/money/money";
import { CryptoIcon } from "~/components/ui/crypto-icon";
import { markOf } from "~/lib/account-icons";
import { AccountMark, FlagMark } from "./account-mark";
import { useRowDates } from "./dates";
import { usePercent } from "./percent";
import { IconTile, Row, type RowPassThrough, RowSub } from "./row";
import type { AccountKind, AccountVM } from "./types";

const KIND_ICON: Record<AccountKind, LucideIcon> = {
	bank: Landmark,
	cash: Banknote,
	invest: ChartNoAxesCombined,
	crypto: Coins,
	property: Building2,
	liability: CreditCard,
};

/**
 * The sub line. With the Wealth page's detail: the currency code, then how
 * it counts (closed, no rate, a liability's APR, the rate type it is valued
 * at), then the day it changed. Without: when it changed and this month's
 * change (the gallery's anatomy).
 */
function useAccountSub(account: AccountVM) {
	const t = useTranslations("rows.account");
	const { short } = useRowDates();
	const percent = usePercent();
	const updated = t("updated", { date: short(account.updated) });
	const d = account.detail;
	if (!d)
		return [
			updated,
			account.change
				? t("change", { change: percent(account.change, { signed: true }) })
				: null,
		];
	const code = account.amount.currency;
	if (d.closedOn)
		return [code, { shrink: t("closed", { date: short(d.closedOn) }) }];
	if (d.noRate)
		return [
			code,
			{
				shrink: (
					<span className="text-attention-text">
						{t("noRate", { currency: code })}
					</span>
				),
			},
		];
	return [
		code,
		d.apr != null ? t("apr", { apr: percent(d.apr) }) : (d.valuedAt ?? null),
		updated,
	];
}

/**
 * AccountRow: a wealth account, its native amount first and the home value
 * under it when the currency differs (Money.pair). Liabilities arrive
 * negative and stay neutral: no meaning color on owing. They read as the
 * plain amount (the Liabilities group already says what they are); the
 * figure attributes keep the server's signed value.
 */
export function AccountRow({
	account,
	onOpen,
	actions,
	handle,
	...rest
}: {
	account: AccountVM;
	onOpen?: () => void;
	actions?: ReactNode;
	/** A grip before the mark, while the list is in a custom order. */
	handle?: ReactNode;
} & RowPassThrough) {
	const sub = useAccountSub(account);
	const sign = account.kind === "liability" ? "never" : undefined;
	const foreign =
		account.home !== undefined &&
		account.home?.currency !== account.amount.currency;
	const picked = markOf({
		icon: account.icon,
		type: account.type,
		currency: account.amount.currency,
	});
	const mark =
		picked.via === "icon" ? (
			<AccountMark icon={picked.icon} name={account.name} />
		) : picked.via === "car" ? (
			<IconTile icon={Car} />
		) : picked.via === "flag" ? (
			<IconTile>
				<FlagMark code={picked.code} size="row" />
			</IconTile>
		) : account.kind === "crypto" ? (
			<IconTile>
				<CryptoIcon
					className="size-5 border-0 bg-transparent"
					currencyCode={account.amount.currency}
				/>
			</IconTile>
		) : (
			<IconTile icon={KIND_ICON[account.kind]} />
		);
	return (
		<Row
			{...rest}
			actions={actions}
			end={
				foreign ? (
					<Money.pair
						figure={account.figure}
						home={account.home ?? null}
						homeFigure={account.homeFigure}
						original={account.amount}
						sign={sign}
					/>
				) : (
					<Money figure={account.figure} sign={sign} value={account.amount} />
				)
			}
			lead={
				handle ? (
					<div className="flex items-center gap-1">
						{handle}
						{mark}
					</div>
				) : (
					mark
				)
			}
			open={onOpen ? { onOpen, label: account.name } : undefined}
			sub={<RowSub parts={sub} />}
			title={account.name}
		/>
	);
}
