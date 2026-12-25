import { useMemo, useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { announceEntryChange } from "@/features/entry/events";
import { ENTITY_CACHE_LIMIT } from "@/features/read/loadCached";
import { useCachedRead } from "@/features/read/useCachedRead";
import { useReloadOnEntryChange } from "@/features/read/useReloadOnEntryChange";
import { TextAction } from "@/ui/TextAction";
import { AccountSheets, type SheetTarget } from "./AccountSheets";
import { actionsOf } from "./actions";
import { ACCOUNT_CACHE_PREFIX, accountCache, fetchAccount } from "./source";

/**
 * Update balance for an account known by its id alone. A closed account takes
 * no new balance, so it offers Reopen first, from the same list of actions as
 * everywhere. Until the account is read there is nothing to offer.
 */
export function UpdateBalanceAction({
	account: { id, name },
	disabled,
}: {
	account: { id: string; name: string };
	disabled: boolean;
}) {
	const t = useTranslations("mobile.wealth.actions");
	const { api, state: session } = useSession();
	const home = session.status === "signedIn" ? session.me?.homeCurrency : null;
	const fetch = useMemo(() => (api ? fetchAccount(api, id) : null), [api, id]);
	const { state, reload } = useCachedRead(accountCache(id), fetch, {
		prefix: ACCOUNT_CACHE_PREFIX,
		keep: ENTITY_CACHE_LIMIT,
	});
	useReloadOnEntryChange(reload);
	const [target, setTarget] = useState<SheetTarget | null>(null);
	if (state.status !== "ready") return null;
	const account = state.data;
	const kind = actionsOf(account).includes("update") ? "update" : "reopen";
	return (
		<>
			<TextAction
				accessibilityLabel={`${t(kind)}, ${name}`}
				disabled={disabled}
				label={t(kind)}
				onPress={() => setTarget({ kind, account })}
			/>
			<AccountSheets
				home={home ?? "USD"}
				onDone={announceEntryChange}
				onTarget={setTarget}
				target={target}
			/>
		</>
	);
}
