"use client";

import { Money } from "~/components/money/money";
import { AccountMark } from "~/components/rows/account-mark";
import { CurrencyFlag } from "~/components/ui/currency-flag";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectSeparator,
	SelectTrigger,
	SelectValue,
} from "~/components/ui/select";
import type { EntryCatalog } from "./shared-ui";

type Place = EntryCatalog["places"][number];

const NONE = "__none";

/**
 * Pick an account (its currency's flag, its name and balance), or no account when
 * `none` is given: the move then touches no account (N75).
 */
export function PlaceSelect({
	places,
	value,
	onChange,
	label,
	none,
}: {
	places: readonly Place[];
	value: string | null;
	onChange: (id: string | null) => void;
	label: string;
	none?: string;
}) {
	return (
		<Select
			kit
			onValueChange={(v) => onChange(v === NONE ? null : v)}
			value={value ?? NONE}
		>
			<SelectTrigger
				aria-label={label}
				className="w-full *:data-[slot=select-value]:flex *:data-[slot=select-value]:flex-1 *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 *:data-[slot=select-value]:text-left"
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{none ? (
					<>
						<SelectItem value={NONE}>{none}</SelectItem>
						<SelectSeparator />
					</>
				) : null}
				{places.map((p) => (
					<SelectItem key={p.id} value={p.id}>
						{p.icon ? (
							<AccountMark icon={p.icon} name={p.name} size="menu" />
						) : (
							<span aria-hidden="true" className="inline-flex shrink-0">
								<CurrencyFlag className="size-4" currencyCode={p.currency} />
							</span>
						)}
						<span className="min-w-0 truncate">{p.name}</span>
						<span className="text-fg-3 text-meta ml-auto shrink-0">
							<Money value={p.balance} />
						</span>
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}
