"use client";

import { parseMoneyInput } from "@retrospend/domain/parse";
import { useTranslations } from "next-intl";
import type { MoneyValue } from "~/components/money/format";
import { MoneyInput } from "~/components/money/money-input";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";

/** The liability terms as typed. */
export interface LiabilityState {
	apr: string;
	minimum: string;
	due: string;
}

/** A typed rate or day: digits with one decimal mark; null when empty or not a number. */
function readNumber(text: string): number | null {
	const clean = text.trim().replace(",", ".").replace(/%$/, "");
	if (!clean) return null;
	const n = Number(clean);
	return Number.isFinite(n) && n >= 0 ? n : null;
}

/** A typed APR the save can't read: an error on the field, never dropped. */
export const aprInvalid = (s: LiabilityState) =>
	s.apr.trim() !== "" && readNumber(s.apr) == null;

/**
 * The liability terms for the save. Minimum payment and due day are only
 * asked when adding: today's dashboard read does not return them, so an
 * edit leaves them as they are (GAPS).
 */
export function readLiability(
	s: LiabilityState,
	debt: boolean,
	currency: string,
	locale: string,
	isNew: boolean,
): {
	apr: number | null;
	minimumPayment: MoneyValue | null;
	dueDay: number | null;
} {
	if (!debt) return { apr: null, minimumPayment: null, dueDay: null };
	const min = isNew ? parseMoneyInput(s.minimum, locale, currency) : null;
	const day = isNew ? readNumber(s.due) : null;
	return {
		apr: readNumber(s.apr),
		minimumPayment: min?.ok ? { minor: min.minor, currency } : null,
		dueDay:
			day != null && Number.isInteger(day) && day >= 1 && day <= 31
				? day
				: null,
	};
}

export function LiabilityFields({
	state,
	onChange,
	currency,
	isNew,
	showErrors,
}: {
	state: LiabilityState;
	onChange: (patch: Partial<LiabilityState>) => void;
	currency: string;
	isNew: boolean;
	showErrors: boolean;
}) {
	const t = useTranslations("wealthPage.sheets.account");
	const badApr = showErrors && aprInvalid(state);
	return (
		<div className="grid grid-cols-2 gap-3">
			<div className="flex flex-col gap-1">
				<Label htmlFor="acct-apr">{t("apr")}</Label>
				<Input
					aria-describedby={badApr ? "acct-apr-error" : undefined}
					aria-invalid={badApr ? true : undefined}
					id="acct-apr"
					inputMode="decimal"
					onChange={(e) => onChange({ apr: e.target.value })}
					value={state.apr}
				/>
				{badApr ? (
					<span
						className="text-danger text-meta"
						id="acct-apr-error"
						role="alert"
					>
						{t("aprInvalid")}
					</span>
				) : null}
			</div>
			{isNew ? (
				<div className="flex flex-col gap-1">
					<Label htmlFor="acct-due">{t("dueDay")}</Label>
					<Input
						id="acct-due"
						inputMode="numeric"
						onChange={(e) => onChange({ due: e.target.value })}
						value={state.due}
					/>
				</div>
			) : null}
			{isNew ? (
				<div className="col-span-2 flex flex-col gap-1">
					<Label htmlFor="acct-min">{t("minimum")}</Label>
					<MoneyInput
						ariaLabel={t("minimum")}
						currency={currency}
						id="acct-min"
						onChange={(next) => onChange({ minimum: next })}
						value={state.minimum}
					/>
				</div>
			) : null}
		</div>
	);
}
